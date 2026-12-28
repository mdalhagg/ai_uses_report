"""Check both scanners against explicit expected values, not just each other."""

import csv
import io
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from backend import scanner

ROOT = Path(__file__).resolve().parents[1]
NODE = """
require("node:os").homedir = () => process.env.TEST_HOME;
if (process.env.NO_ZSTD === '1') require("node:zlib").zstdDecompressSync = undefined;
const s = require("./extension/lib/scanner");
const opts = {days: 7, provider: "codex", tzOffset: 0};
const data = s.collectReport(opts);
const csv = s.exportCsvBuffer({...opts, period: "yesterday"}).toString("utf8");
console.log(JSON.stringify({data, csv}));
"""


def usage(inp, out=0, cached=0):
    return {"input_tokens": inp, "output_tokens": out, "cached_input_tokens": cached}


def event(total, last=None, day=0):
    stamp = datetime.now(timezone.utc).replace(hour=12) - timedelta(days=day)
    return {"type": "event_msg", "timestamp": stamp.isoformat(), "payload": {
        "type": "token_count", "info": {"total_token_usage": total, "last_token_usage": last or total}}}


def csv_rows(text):
    return list(csv.DictReader(io.StringIO(text.removeprefix("\ufeff"))))


class ScannerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = home = Path(temp.name)
        t3 = home / ".t3" / "userdata"
        overrides = patch.multiple(scanner, HOME=home, T3_USERDATA=t3, T3_AG_CACHE=t3 / "cache.json",
                                   T3_RATES_FILE=t3 / "usage-model-rates.json", T3_STATE_DB=t3 / "state.sqlite")
        overrides.start()
        self.addCleanup(overrides.stop)

    def write(self, filename, *events, session="one", model="test", archived=False):
        parent = "archived_sessions" if archived else "sessions"
        path = self.home / ".codex" / parent / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        data = [{"type": "session_meta", "payload": {"id": session}},
                {"type": "turn_context", "payload": {"model": model}}, *events]
        raw = ("\n".join(json.dumps(row) for row in data) + "\n").encode()
        path.write_bytes(scanner._zstd.compress(raw) if filename.endswith(".zst") else raw)
        return path

    def reports(self, *, no_zstd=False):
        env = {**os.environ, "TEST_HOME": str(self.home), "NO_ZSTD": str(int(no_zstd))}
        node = json.loads(subprocess.check_output(["node", "--no-warnings", "-e", NODE], cwd=ROOT, env=env))
        with patch.object(scanner, "_zstd", None if no_zstd else scanner._zstd):
            web = scanner.collect_report(7, "codex", 0)
            payload = scanner.export_csv_bytes(7, "codex", 0, "yesterday").decode()
        for key in ("periods", "models", "sources", "daily", "rate_sources"):
            self.assertEqual(web[key], node["data"][key], key)
        self.assertEqual(len(web["warnings"]), len(node["data"]["warnings"]))
        for text in (node["csv"], payload):
            self.assertTrue(text.startswith("\ufeff"))
            rows = csv_rows(text)
            self.assertEqual([row["date"] for row in rows], [web["yesterday"]])
            self.assertEqual(int(rows[0]["total_incl_cache"]), web["periods"]["yesterday"]["total_all"])
        return web

    def test_forks_and_duplicates_in_either_order(self):
        initial = event(usage(100, 10, 60), day=1)
        child = event(usage(120, 12, 68), usage(20, 2, 8))
        first = self.write("a.jsonl", initial, initial)
        self.write("b.jsonl", child)
        self.write("copy.jsonl", initial, archived=True)
        for _ in range(2):
            r = self.reports()
            self.assertEqual(r["periods"]["week"]["total_all"], 132)
            self.assertEqual(r["periods"]["week"]["calls"], 2)
            self.assertEqual(r["periods"]["today"]["fresh_io"], 14)
            self.assertEqual(r["models"]["week"][0]["last_seen"], r["today"])
            if first.name == "a.jsonl":
                first = first.rename(first.with_name("z.jsonl"))
        self.write("sibling.jsonl", event(usage(130, 13, 79), usage(30, 3, 19)))
        self.assertEqual(self.reports()["periods"]["week"]["total_all"], 165)

    def test_bad_rows_resets_and_cache_invalidation(self):
        path = self.write("broken.jsonl", event(usage(80, 8)), None, event(usage("bad")), event(usage(20, 2)))
        r = self.reports()
        self.assertEqual(r["periods"]["today"]["total_all"], 110)
        self.assertEqual(len(r["warnings"]), 1)
        with path.open("ab") as f:
            f.write((json.dumps(event(usage(21, 3), usage(1, 1))) + "\n").encode())
        self.assertEqual(self.reports()["periods"]["today"]["total_all"], 112)

    @unittest.skipIf(scanner._zstd is None, "requires Python zstd")
    def test_zstd_unavailable_or_damaged(self):
        self.write("plain.jsonl", event(usage(11)), archived=True)
        path = self.write("compressed.jsonl.zst", event(usage(25)), session="two")
        self.assertEqual(self.reports()["periods"]["week"]["total_all"], 36)
        missing = self.reports(no_zstd=True)
        self.assertEqual(missing["sources"]["week"][0]["source"], "codex-archived")
        self.assertIn("zstd", missing["warnings"][0])
        self.assertEqual(missing["periods"]["today"]["total_all"], 11)
        path.write_bytes(path.read_bytes()[:-3])
        corrupt = self.reports()
        self.assertEqual(len(corrupt["warnings"]), 1)
        self.assertEqual(corrupt["periods"]["today"]["total_all"], 11)

    def test_price_coverage_and_periods(self):
        self.write("old.jsonl", event(usage(10), day=1), session="unknown")
        self.write("new.jsonl", event(usage(300000, 1000, 100000)), model="gpt-6.3-astra")
        r = self.reports()
        self.assertEqual(r["rate_sources"], ["bundled"])
        self.assertIsNone(r["periods"]["yesterday"]["cost_usd"])
        self.assertEqual(r["periods"]["week"]["unpriced_calls"], 1)
        self.assertEqual(r["periods"]["week"]["cost_usd"], 3.34)
        for period, count in [("today", 1), ("yesterday", 1), ("week", 7), ("month", 30), ("quarter", 90), (None, 14)]:
            rows = csv_rows(scanner.export_csv_bytes(14, "codex", 0, period).decode())
            self.assertEqual(len(rows), count)
            if period == "yesterday":
                self.assertEqual(rows[0]["estimated_cost_usd"], "")
                self.assertEqual(rows[0]["pricing_status"], "unavailable")
        custom = self.home / ".ai-uses-report" / "rates.json"
        custom.parent.mkdir()
        custom.write_text(json.dumps({"document": {"gpt-6.3-astra": {
            "input_cost_per_token": 1e-6, "cache_read_input_token_cost": 0, "output_cost_per_token": 2e-6}}}))
        self.assertEqual(self.reports()["periods"]["today"]["cost_usd"], 0.202)
        custom.write_text("invalid")
        self.assertEqual(len(self.reports()["warnings"]), 1)

    def test_session_limit_does_not_hide_results(self):
        for i in range(51):
            self.write(f"{i}.jsonl", event(usage(i + 1)), session=f"row-{i}")
        r = self.reports()
        self.assertEqual(len(r["sessions"]["today"]), 51)
        self.assertEqual(r["periods"]["today"]["sessions"], 51)


if __name__ == "__main__":
    unittest.main()
