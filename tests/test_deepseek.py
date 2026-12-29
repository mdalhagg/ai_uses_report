"""Verify DeepSeek Harness JSONL/ZSTD parsing, model switches, dedupe, projects, and Python/Node parity."""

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
if (process.env.NO_ZSTD === '1') require("node:zlib").zstdDecompressSync = undefined;
const s = require("./extension/lib/scanner");
const ds = s.collectReport({days: 7, provider: "deepseek", tzOffset: 0});
const all = s.collectReport({days: 7, provider: "all", tzOffset: 0});
const csv = s.exportCsvBuffer({days: 7, provider: "all", tzOffset: 0, period: "today"}).toString("utf8");
console.log(JSON.stringify({ds, all, csv}));
"""


def dsh_msg(ts_ms, seq, inp, cached, cw, out):
    return {
        "type": "assistant/message",
        "seq": seq,
        "time": ts_ms,
        "data": {
            "turn": 1,
            "step": seq,
            "usage": {
                "inputTokens": inp,
                "cacheReadTokens": cached,
                "cacheWriteTokens": cw,
                "outputTokens": out,
                "totalTokens": inp + cached + cw + out,
            },
        },
    }


class DeepSeekTest(unittest.TestCase):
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
        env_patch = patch.dict(os.environ, {"DSH_HOME": "", "CLAUDE_CONFIG_DIR": ""}, clear=False)
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def write_dsh(self, rel, rows, compressed=True):
        p = self.home / ".dsh" / "sessions" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        if compressed:
            # Write concatenated independent zstd frames just like DeepSeek Harness appends them.
            payload = b"".join(
                scanner._zstd.compress(((json.dumps(r) if not isinstance(r, str) else r) + "\n").encode("utf-8"))
                for r in rows
            )
            p.write_bytes(payload)
        else:
            raw = ("\n".join(json.dumps(r) if not isinstance(r, str) else r for r in rows) + "\n").encode("utf-8")
            p.write_bytes(raw)
        return p

    def test_dsh_model_switch_dedupe_bad_lines_and_parity(self):
        now_ms = int((datetime.now(timezone.utc) - timedelta(minutes=20)).timestamp() * 1000)
        rows = [
            {"type": "session", "id": "session-ds-1", "cwd": r"G:\repos\ds-project", "createdAt": now_ms - 5000},
            {"type": "request/context", "seq": 10, "time": now_ms - 2000, "data": {"model": "deepseek-flash"}},
            dsh_msg(now_ms, 11, 1000, 4000, 0, 200),
            dsh_msg(now_ms, 11, 1000, 4000, 0, 200),  # duplicate
            {"type": "request/context", "seq": 12, "time": now_ms + 500, "data": {"model": "deepseek-v4-pro"}},
            dsh_msg(now_ms + 1000, 13, 500, 1000, 100, 300),
            "corrupted json line",
        ]
        compressed = scanner._zstd is not None
        self.write_dsh("proj/session-ds-1/session.v4.jsonl.zstd" if compressed else "proj/session-ds-1/session.v4.jsonl",
                       rows, compressed=compressed)

        env = {**os.environ, "TEST_HOME": str(self.home), "DSH_HOME": "", "CLAUDE_CONFIG_DIR": "", "NO_ZSTD": "0"}
        node = json.loads(subprocess.check_output(["node", "--no-warnings", "-e", NODE_SCRIPT], cwd=ROOT, env=env))
        py_ds = scanner.collect_report(7, "deepseek", 0)
        py_all = scanner.collect_report(7, "all", 0)

        self.assertEqual(py_ds["periods"]["week"]["calls"], 2)
        self.assertEqual(py_ds["periods"]["week"]["total_all"], 7100)
        self.assertEqual(py_ds["periods"]["week"]["fresh_io"], 2100)
        self.assertEqual(py_ds["daily"][-1]["ds_total"], 7100)
        self.assertEqual(len(py_ds["warnings"]), 1)
        self.assertEqual({m["model"] for m in py_ds["models"]["week"]}, {"deepseek-flash", "deepseek-v4-pro"})
        self.assertEqual(py_all["projects"]["week"][0]["project"], "ds-project")
        self.assertEqual(py_all["projects"]["week"][0]["providers"], ["deepseek"])

        for key in ("periods", "providers_week", "projects", "models", "sources", "daily"):
            self.assertEqual(py_ds[key], node["ds"][key], key)
            self.assertEqual(py_all[key], node["all"][key], key)
        self.assertIn("deepseek_total", node["csv"].splitlines()[0])

        if compressed:
            env_no_zstd = {**env, "NO_ZSTD": "1"}
            node_nz = json.loads(subprocess.check_output(["node", "--no-warnings", "-e", NODE_SCRIPT], cwd=ROOT, env=env_no_zstd))
            with patch.object(scanner, "_zstd", None):
                py_nz = scanner.collect_report(7, "deepseek", 0)
            self.assertEqual(py_nz["periods"]["week"]["total_all"], 0)
            self.assertIn("zstd", py_nz["warnings"][0])
            self.assertIn("zstd", node_nz["ds"]["warnings"][0])


if __name__ == "__main__":
    unittest.main()
