"""Verify Claude Code JSONL parsing, deduplication, project extraction, burn rate, and Python/Node parity."""

import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from backend import scanner

ROOT = Path(__file__).resolve().parents[1]
NODE_SCRIPT = """
require("node:os").homedir = () => process.env.TEST_HOME;
const s = require("./extension/lib/scanner");
const all = s.collectReport({days: 7, provider: "all", tzOffset: 0});
const cl = s.collectReport({days: 7, provider: "claude", tzOffset: 0});
const csv = s.exportCsvBuffer({days: 7, provider: "all", tzOffset: 0, period: "today"}).toString("utf8");
console.log(JSON.stringify({all, cl, csv}));
"""


def claude_row(ts, *, session="cl-sess-1", msg_id="m1", req_id="r1", model="claude-sonnet-4-6",
               cwd="/work/my-app", inp=100, cached=400, cw=50, out=80, thinking=20):
    return {
        "type": "assistant",
        "timestamp": ts.isoformat(),
        "sessionId": session,
        "requestId": req_id,
        "cwd": cwd,
        "message": {
            "id": msg_id,
            "model": model,
            "usage": {
                "input_tokens": inp,
                "cache_read_input_tokens": cached,
                "cache_creation_input_tokens": cw,
                "output_tokens": out,
                "thinking_tokens": thinking,
            },
        },
    }


class ClaudeAndFeaturesTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        t3 = self.home / ".t3" / "userdata"
        overrides = patch.multiple(
            scanner,
            HOME=self.home,
            T3_USERDATA=t3,
            T3_AG_CACHE=t3 / "cache.json",
            T3_RATES_FILE=t3 / "usage-model-rates.json",
            T3_STATE_DB=t3 / "state.sqlite",
        )
        overrides.start()
        self.addCleanup(overrides.stop)
        env_patch = patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": ""}, clear=False)
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def write_claude(self, rel, rows):
        p = self.home / ".claude" / "projects" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        lines = [json.dumps(r) if not isinstance(r, str) else r for r in rows]
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return p

    def write_codex(self, rel, rows, session="cx-1", cwd="G:\\repos\\demo-api"):
        p = self.home / ".codex" / "sessions" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        data = [
            {"type": "session_meta", "payload": {"id": session, "cwd": cwd}},
            {"type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            *rows,
        ]
        p.write_text("\n".join(json.dumps(r) for r in data) + "\n", encoding="utf-8")
        return p

    def test_claude_streaming_dedupe_projects_burn_rate_and_parity(self):
        now = datetime.now(timezone.utc)
        recent = now - timedelta(minutes=30)
        old_prev_week = now - timedelta(days=9)

        # Two streaming snapshots for the same msg_id/req_id; scanner must keep the larger one.
        self.write_claude("proj-a/session1.jsonl", [
            claude_row(recent, msg_id="m1", req_id="r1", inp=100, cached=400, cw=50, out=20),
            claude_row(recent + timedelta(seconds=1), msg_id="m1", req_id="r1", inp=100, cached=400, cw=50, out=80, thinking=15),
            claude_row(recent, msg_id="m2", req_id="r2", model="<synthetic>", inp=999, out=999),
            "not json at all",
            claude_row(old_prev_week, msg_id="m3", req_id="r3", inp=200, cached=0, cw=0, out=50, cwd="/work/legacy-app"),
        ])

        # Also add one Codex event in the same workspace basename to test multi-agent project merge.
        self.write_codex("cx1.jsonl", [{
            "type": "event_msg",
            "timestamp": recent.isoformat(),
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {"input_tokens": 300, "cached_input_tokens": 100, "output_tokens": 40},
                    "last_token_usage": {"input_tokens": 300, "cached_input_tokens": 100, "output_tokens": 40},
                },
            },
        }], cwd="C:\\src\\my-app")

        env = {**os.environ, "TEST_HOME": str(self.home), "CLAUDE_CONFIG_DIR": ""}
        node = json.loads(subprocess.check_output(["node", "--no-warnings", "-e", NODE_SCRIPT], cwd=ROOT, env=env))
        py_all = scanner.collect_report(7, "all", 0)
        py_cl = scanner.collect_report(7, "claude", 0)

        # Verify Claude-only totals (100 + 400 + 50 + 80 = 630; synthetic ignored; 1 bad line warning)
        self.assertEqual(py_cl["periods"]["week"]["total_all"], 630)
        self.assertEqual(py_cl["periods"]["week"]["calls"], 1)
        self.assertEqual(py_cl["previous_periods"]["week"]["total_all"], 250)
        self.assertEqual(len(py_cl["warnings"]), 1)
        self.assertEqual(py_cl["daily"][-1]["cl_total"], 630)
        self.assertGreater(py_cl["periods"]["week"]["cost_usd"], 0)

        # Verify combined multi-agent project grouping ("my-app" has both claude + codex)
        proj_map = {p["project"]: p for p in py_all["projects"]["week"]}
        self.assertIn("my-app", proj_map)
        self.assertEqual(proj_map["my-app"]["providers"], ["claude", "codex"])
        self.assertEqual(proj_map["my-app"]["total_all"], 630 + 340)

        # Verify rolling 5h/24h burn rate
        self.assertEqual(py_all["burn_rate"]["last_5h"]["total_all"], 970)
        self.assertEqual(py_all["burn_rate"]["last_24h"]["total_all"], 970)
        self.assertAlmostEqual(py_all["burn_rate"]["last_5h"]["rate_per_hour_total"], 194.0)

        # Exact parity with Node scanner across new fields
        for key in ("periods", "previous_periods", "providers_week", "projects", "models", "sources", "daily"):
            self.assertEqual(py_all[key], node["all"][key], key)
            self.assertEqual(py_cl[key], node["cl"][key], key)
        self.assertEqual(py_all["burn_rate"]["last_5h"]["total_all"], node["all"]["burn_rate"]["last_5h"]["total_all"])
        self.assertIn("claude_total", node["csv"].splitlines()[0])


if __name__ == "__main__":
    unittest.main()
