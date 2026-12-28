"""Use the same synthetic tree for the web backend and the VSIX scanner."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import inventory


ROOT = Path(__file__).resolve().parents[1]
MIB = 1024**2
LIVE = {
    "models": {"window": [
        {"provider": "codex", "model": "live-model", "last_seen": "2026-05-14",
         "total_all": 44, "calls": 2, "cache_hit_pct": 10},
    ]},
    "sessions": {"window": []},
    "warnings": ["upstream"],
}


class InventoryTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = home = Path(temp.name).resolve()
        extra = home / "custom"
        self.env = {
            "HF_HOME": str(home / "hf"),
            "HF_HUB_CACHE": str(home / "hf" / "hub"),
            "OLLAMA_MODELS": str(home / "ollama"),
            "AI_USES_REPORT_MODEL_DIRS": os.pathsep.join(map(str, (extra, extra / "sub", home / "more"))),
        }

        def write(name, payload):
            path = home / name
            path.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(payload, int):
                with path.open("wb") as f:
                    f.truncate(payload)
            else:
                path.write_text(payload if isinstance(payload, str) else json.dumps(payload), encoding="utf-8")
            return path

        write("custom/sub/A.gguf", 12 * MIB)
        write("custom/sub/B.gguf", 13 * MIB)
        for n in (1, 2):
            write(f"custom/sub/C-0000{n}-of-00002.gguf", 6 * MIB)
        write("more/D.onnx", 11 * MIB)
        write("more/broken-00001-of-00002.gguf", 11 * MIB)
        write("more/.git/irrelevant.bin", 15 * MIB)
        # An index can include auxiliary weights not named like the main shards.
        repo = "hf/hub/models--org--repo"
        weights = ["model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors", "model-mtp.safetensors"]
        for revision in ("first", "second"):
            prefix = f"{repo}/snapshots/{revision}"
            write(f"{prefix}/model.safetensors.index.json", {"weight_map": dict(enumerate(weights))})
            for name in weights:
                blob = home / repo / "blobs" / name
                if not blob.exists():
                    write(blob, 11 * MIB)
                os.link(blob, home / prefix / name)
        write("ollama/blobs/sha256-shared", 2 * MIB)
        for tag, digest in [("a", "shared"), ("b", "shared"), ("missing", "missing")]:
            write(f"ollama/manifests/tool/repo/{tag}", {"layers": [{"size": 2 * MIB, "digest": "sha256:" + digest}]})
        write(".qwen/usage_record.jsonl", "\n".join([
            json.dumps({"timestamp": 1704067200000, "models": {"ok": {"requests": 1, "totalTokens": 10}}}),
            "{invalid",
            json.dumps({"timestamp": 1704067200000, "models": {"ok": {"requests": 1, "totalTokens": 20},
                                                             "failed": {"requests": 1, "errors": 1}}}),
        ]))

    def python_result(self):
        home = self.home
        with patch.dict(os.environ, self.env), patch.multiple(
            inventory, HOME=home, T3_USERDATA=home / "t3", T3_AG_CACHE=home / "cache.json",
            T3_MANIFEST=home / "manifest.json", CODEX_MODELS_CACHE=home / "models.json",
            MINIMAX_CONFIG=home / "mini.yaml", QWEN_USAGE=home / ".qwen" / "usage_record.jsonl",
            load_rates=dict, load_enum_map=dict, resolve_rate=lambda *_: None,
        ), patch.object(inventory, "collect_report", return_value=LIVE) as report:
            # Isolate default Windows drive roots without bypassing custom path parsing.
            roots = [(tool, path) for tool, path in inventory._model_roots() if home in path.parents]
            with patch.object(inventory, "_model_roots", return_value=roots):
                result = inventory.collect_device_models(tz_offset=-4)
            report.assert_called_once_with(days=90, provider="all", tz_offset=-4)
            return result

    def test_inventory(self):
        result = self.python_result()
        items = {i["id"]: i for i in result["items"]}
        summary = result["summary"]
        self.assertEqual((summary["used_count"], summary["failed_count"]), (2, 1))
        self.assertEqual((summary["local_on_disk"], summary["manifest_only_count"]), (7, 1))
        self.assertEqual(summary["local_disk_bytes"], (12 + 13 + 12 + 11 + 33 + 2) * MIB)
        self.assertEqual(items["org/repo"]["size_bytes"], 33 * MIB)
        self.assertEqual(items["C"]["size_bytes"], 12 * MIB)
        self.assertEqual(items["ok"]["tokens"], 30)
        self.assertEqual(items["ok"]["last_seen"], "2023-12-31")
        self.assertEqual(items["failed"]["status"], "used_err")
        self.assertEqual(items["live-model"]["last_seen"], "2026-05-14")
        self.assertIn("upstream", result["warnings"])
        self.assertTrue(any("Qwen" in w for w in result["warnings"]))
        self.assertTrue(any("1/2" in w for w in result["warnings"]))

    @unittest.skipUnless(shutil.which("node"), "Node is required for parity checks")
    def test_node_matches_python(self):
        script = """
            const fs = require("node:fs");
            const path = require("node:path");
            const home = process.env.FIXTURE_HOME;
            const scanner = require("./extension/lib/scanner");
            Object.assign(scanner, {
                HOME: home, T3_USERDATA: path.join(home, "t3"), T3_AG_CACHE: path.join(home, "cache.json"),
                loadEnumMap: () => ({}), loadRates: () => ({}), resolveRate: () => null,
                collectReport: ({tzOffset}) => {
                    if (tzOffset !== -4) throw Error("wrong timezone");
                    return JSON.parse(process.env.FIXTURE_LIVE);
                }
            });
            const inventory = require("./extension/lib/inventory");
            const realpath = fs.realpathSync;
            fs.realpathSync = (dir) => {
                if (!dir.startsWith(home + path.sep)) throw Error("outside fixture");
                return realpath(dir);
            };
            process.stdout.write(JSON.stringify(inventory.collectDeviceModels({tzOffset:-4})));
        """
        env = {**os.environ, **self.env, "FIXTURE_HOME": str(self.home), "FIXTURE_LIVE": json.dumps(LIVE)}
        node = json.loads(subprocess.check_output(["node", "--no-warnings", "-e", script], cwd=ROOT, env=env))
        web = self.python_result()
        self.assertEqual(node["summary"], web["summary"])
        self.assertCountEqual(node["items"], web["items"])
        self.assertCountEqual(node["warnings"], web["warnings"])


if __name__ == "__main__":
    unittest.main()
