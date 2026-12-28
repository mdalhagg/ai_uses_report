"""Validate the release artifact, including offline worker startup in a clean home."""

import json
import subprocess
import tempfile
import zipfile
from pathlib import Path
from xml.etree import ElementTree

EXT = Path(__file__).resolve().parent
SMOKE = """
const { Worker } = require("node:worker_threads");
const path = require("node:path");
const assert = require("node:assert/strict");
const worker = new Worker(path.resolve("lib/scan-worker.js"));
const timer = setTimeout(() => { worker.terminate(); throw Error("scan timeout"); }, 15000);
worker.on("message", ({data, error}) => {
  clearTimeout(timer);
  worker.terminate();
  assert.equal(error, undefined);
  assert.deepEqual(data.warnings, []);
  assert.deepEqual(data.rate_sources, ["bundled"]);
  assert.equal(data.periods.today.total_all, 0);
});
worker.postMessage({id: 1, command: "stats", options: {provider: "all"}});
"""


def verify():
    import os

    pkg = json.loads((EXT / "package.json").read_text(encoding="utf-8"))
    version = pkg["version"]
    if os.getenv("GITHUB_REF_TYPE") == "tag" and os.environ["GITHUB_REF_NAME"] != f"v{version}":
        raise ValueError("Release tag must match the extension version")
    vsix = EXT / "dist" / f"{pkg['name']}-{version}.vsix"
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(vsix) as archive:
        if archive.testzip() or json.loads(archive.read("extension/package.json")) != pkg:
            raise ValueError("Invalid archive or package metadata")
        identity = ElementTree.fromstring(archive.read("extension.vsixmanifest")).find(".//{*}Identity")
        if identity.get("Version") != version or identity.get("Publisher") != pkg["publisher"]:
            raise ValueError("Manifest version or publisher mismatch")
        for name in ("CHANGELOG.md", "PRIVACY.md", "README.md", "LICENSE",
                     "static/app.js", "static/i18n.js", "static/index.html", "static/styles.css", "backend/bridge.py",
                     "backend/rates.json", "backend/report-schema.json", "lib/scan-worker.js",
                     "media/vscode-bridge.js", "media/sidebar.js", "extension.js"):
            archive.getinfo("extension/" + name)
        archive.extractall(tmp)
        home = Path(tmp) / "home"
        home.mkdir()
        env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home)}
        subprocess.run(["node", "--no-warnings", "-e", SMOKE], cwd=Path(tmp) / "extension", env=env, check=True)
    print("Verified", vsix.name)


if __name__ == "__main__":
    verify()
