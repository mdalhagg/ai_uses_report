"""Read synthetic Antigravity protobuf records from real SQLite and WAL files."""

import datetime as dt
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from backend import scanner


ROOT = Path(__file__).resolve().parents[1]
PRIMARY = Path(".gemini/antigravity/conversations/main.db")
REPLICA = Path(".gemini/antigravity-ide/conversations/replica.db")


def varint(n):
    result = bytearray()
    while n >= 128:
        result.append(128 | (n & 127))
        n >>= 7
    return bytes(result) + bytes([n])


def field(key, value):
    if isinstance(value, int):
        return varint(key << 3) + varint(value)
    return varint((key << 3) | 2) + varint(len(value)) + value


def metadata(seconds, ids, model=87501, timestamp_field=7):
    timestamp = field(1, seconds) + field(2, 321_000_000)
    # Uncached input, output, cache creation, cache hit and reasoning respectively.
    usage = field(1, model) + field(2, 150) + field(3, 40) + field(4, 7) + field(5, 300) + field(9, 12)
    usage += b"".join(field(key, value) for key, value in ids.items())
    return field(timestamp_field, timestamp) + field(9, usage)


def create_db(path, rows):
    path.parent.mkdir(parents=True)
    with closing(sqlite3.connect(path)) as con:
        con.execute("CREATE TABLE steps (metadata BLOB)")
        con.executemany("INSERT INTO steps VALUES (?)", [(row,) for row in rows])
        con.execute("CREATE TABLE gen_metadata (data BLOB)")
        con.execute("INSERT INTO gen_metadata VALUES (?)", (b'{"model":"GEMINI-FIXTURE"}',))
        con.commit()


class AntigravityTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve() / "home"
        # Stay within the seven-day report even if a test crosses midnight.
        self.when = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=2)).replace(
            hour=23, minute=45, second=0, microsecond=0)
        second = int(self.when.timestamp())
        first = metadata(second, {11: b"request", 12: b"trace", 7: b"response"})
        create_db(self.home / PRIMARY, [first, first, None, b"\x4a\xff", field(9, field(2, 42))])
        create_db(self.home / REPLICA, [
            metadata(second, {11: b"request"}),
            metadata(second, {12: b"trace"}),
            metadata(second, {7: b"response"}),
            metadata(second + 5, {11: b"another"}, model=87502, timestamp_field=32),
        ])
        self.wal_row = metadata(second + 15, {11: b"wal"})
        self.db_row = metadata(second + 20, {11: b"file"})
        t3 = self.home / ".t3" / "userdata"
        t3.mkdir(parents=True)
        cache = t3 / "usage-antigravity-cache-v1.json"
        cache.write_text(json.dumps({"strings": ["mapped-model"], "databases": {"test": {"m": [[87501, 0]]}}}),
                         encoding="utf-8")
        paths = patch.multiple(scanner, HOME=self.home, T3_USERDATA=t3, T3_AG_CACHE=cache,
                               T3_RATES_FILE=t3 / "rates.json", T3_STATE_DB=t3 / "statev2.sqlite")
        paths.start()
        self.addCleanup(paths.stop)
        self.addCleanup(scanner._ag_events.cache_clear)

    def test_fields_deduplication_and_timezone(self):
        def scan(offset):
            records, warnings = scanner.scan_antigravity(
                self.when.date().isoformat(), 0, scanner.get_local_tz(offset), scanner.load_enum_map())
            self.assertEqual(warnings, [])
            return records

        records = scan(0)
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0], {
            "provider": "antigravity", "source": "antigravity-desktop", "session": "main", "project": "",
            "ts_ms": int(self.when.timestamp()) * 1000 + 321, "day": self.when.date().isoformat(),
            "hour": 23, "model": "mapped-model", "uncached": 150, "cached": 300,
            "cache_write": 7, "output": 40, "reasoning": 12,
        })
        self.assertEqual(records[1]["model"], "gemini-fixture")
        self.assertEqual(records[1]["source"], "antigravity-ide")
        before = scanner._ag_events.cache_info().hits
        shifted = scan(5.5)
        self.assertGreaterEqual(scanner._ag_events.cache_info().hits, before + 2)
        self.assertEqual(len(shifted), 2)
        self.assertEqual(shifted[0]["hour"], 5)
        self.assertEqual(shifted[0]["day"], (self.when.date() + dt.timedelta(days=1)).isoformat())

    def _web_sequence(self):
        def report(offset):
            result = scanner.collect_report(days=7, provider="antigravity", tz_offset=offset)
            self.assertEqual(result["warnings"], [])
            return {name: result[name]["window"] for name in ("periods", "models", "sessions", "sources")}

        path = self.home / PRIMARY
        with closing(sqlite3.connect(path)) as writer:
            self.assertEqual(writer.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            writer.execute("PRAGMA wal_autocheckpoint=0")
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
            results = [report(0), report(5.5)]
            original = path.read_bytes()
            writer.execute("INSERT INTO steps VALUES (?)", (self.wal_row,))
            writer.commit()
            self.assertEqual(path.read_bytes(), original)
            self.assertGreater(Path(str(path) + "-wal").stat().st_size, 0)
            results.append(report(0))
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()
            writer.execute("PRAGMA journal_mode=DELETE").fetchall()
            results.append(report(0))
            writer.execute("INSERT INTO steps VALUES (?)", (self.db_row,))
            writer.commit()
        # Avoid coarse timestamp resolution on some file systems.
        changed = path.stat().st_mtime + 3
        os.utime(path, (changed, changed))
        results.append(report(0))
        self.assertEqual([r["periods"]["calls"] for r in results], [2, 2, 3, 3, 4])
        self.assertEqual([r["periods"]["total_all"] for r in results], [994, 994, 1491, 1491, 1988])
        return results

    def test_cache_invalidation(self):
        self._web_sequence()

    @unittest.skipUnless(shutil.which("node"), "Node is required for parity checks")
    def test_node_matches_python_across_wal_and_database_updates(self):
        # Run both changes inside a single Node instance so the cache stays warm.
        home = self.home.with_name("node")
        shutil.copytree(self.home, home)
        script = """
            const fs = require("node:fs");
            const { DatabaseSync } = require("node:sqlite");
            require("node:os").homedir = () => process.env.FIXTURE_HOME;
            const scanner = require("./extension/lib/scanner");
            function report(tzOffset) {
                const data = scanner.collectReport({days: 7, provider: "antigravity", tzOffset});
                if (data.warnings.length) throw Error(data.warnings.join(", "));
                return Object.fromEntries(["periods", "models", "sessions", "sources"].map(k => [k, data[k].window]));
            }
            const path = process.env.FIXTURE_DB;
            const db = new DatabaseSync(path);
            db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)");
            const results = [report(0), report(5.5)];
            const original = fs.readFileSync(path);
            db.prepare("INSERT INTO steps VALUES (?)").run(Buffer.from(process.env.WAL_ROW, "hex"));
            if (!original.equals(fs.readFileSync(path))) throw Error("WAL update reached database file");
            results.push(report(0));
            db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
            results.push(report(0));
            db.prepare("INSERT INTO steps VALUES (?)").run(Buffer.from(process.env.DB_ROW, "hex"));
            db.close();
            const changed = fs.statSync(path).mtimeMs / 1000 + 3;
            fs.utimesSync(path, changed, changed);
            results.push(report(0));
            process.stdout.write(JSON.stringify(results));
        """
        env = {**os.environ, "FIXTURE_HOME": str(home), "FIXTURE_DB": str(home / PRIMARY),
               "WAL_ROW": self.wal_row.hex(), "DB_ROW": self.db_row.hex()}
        output = subprocess.check_output(["node", "--no-warnings", "-e", script], cwd=ROOT, env=env, timeout=30)
        self.assertEqual(json.loads(output), self._web_sequence())


if __name__ == "__main__":
    unittest.main()
