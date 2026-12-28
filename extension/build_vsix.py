#!/usr/bin/env python3
"""
Zero-dependency VSIX packager for AiUsesReport (VS Code / Antigravity IDE).
1. Generates crisp 128x128 media/icon.png using Python stdlib (struct + zlib).
2. Packages extension/ + shared ../backend/ + ../static/ into dist/<name>-<version>.vsix.
"""

from __future__ import annotations

import json
import struct
import xml.sax.saxutils as saxutils
import zipfile
import zlib
from pathlib import Path

EXT_DIR = Path(__file__).resolve().parent
REPO_DIR = EXT_DIR.parent
DIST_DIR = EXT_DIR / "dist"
ICON_PNG = EXT_DIR / "media" / "icon.png"


def _png_chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def _inside_rounded_rect(x: int, y: int, x0: int, y0: int, x1: int, y1: int, r: int) -> bool:
    if x < x0 or x > x1 or y < y0 or y > y1:
        return False
    cx = x0 + r if x < x0 + r else (x1 - r if x > x1 - r else x)
    cy = y0 + r if y < y0 + r else (y1 - r if y > y1 - r else y)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def generate_icon_png(path: Path, size: int = 128) -> None:
    """Crisp Studio Ledger emblem: deep navy rounded square with cobalt/teal/amber telemetry bars."""
    rows = bytearray()
    for y in range(size):
        rows.append(0)  # filter byte
        for x in range(size):
            if not _inside_rounded_rect(x, y, 4, 4, size - 5, size - 5, 24):
                rows.extend((0, 0, 0, 0))
                continue
            # Subtle vertical navy gradient background
            t = y / (size - 1)
            r = int(14 + (11 - 14) * t)
            g = int(23 + (17 - 23) * t)
            b = int(38 + (28 - 38) * t)
            a = 255

            # Subtle inner border highlight
            if not _inside_rounded_rect(x, y, 6, 6, size - 7, size - 7, 22):
                r, g, b = 38, 56, 86

            # 3 rising telemetry bars (Antigravity cobalt, Codex teal, Amber peak)
            if _inside_rounded_rect(x, y, 26, 66, 46, 98, 5):
                r, g, b = 79, 139, 255   # #4F8BFF
            elif _inside_rounded_rect(x, y, 54, 46, 74, 98, 5):
                r, g, b = 45, 212, 191   # #2DD4BF
            elif _inside_rounded_rect(x, y, 82, 28, 102, 98, 5):
                r, g, b = 245, 158, 11   # #F59E0B
            # Baseline rule
            elif 99 <= y <= 102 and 24 <= x <= 104:
                r, g, b = 62, 82, 112

            rows.extend((r, g, b, a))

    ihdr = struct.pack("!IIBBBBB", size, size, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(rows), level=9)
    png = b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", idat) + _png_chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)


def build_vsix_manifest(pkg: dict) -> str:
    esc = saxutils.escape
    pub = esc(pkg["publisher"])
    name = esc(pkg["name"])
    ver = esc(pkg["version"])
    display = esc(pkg.get("displayName", name))
    desc = esc(pkg.get("description", ""))
    engine = esc(pkg.get("engines", {}).get("vscode", "^1.85.0"))
    cats = ",".join(pkg.get("categories", ["Other"]))
    tags = ",".join(pkg.get("keywords", []))

    repo_url = esc((pkg.get("repository") or {}).get("url", ""))
    homepage = esc(pkg.get("homepage", ""))
    bugs_url = esc((pkg.get("bugs") or {}).get("url", ""))
    banner = pkg.get("galleryBanner") or {}
    brand_color = esc(banner.get("color", "#0e1726"))
    brand_theme = esc(banner.get("theme", "dark"))

    return f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{name}" Version="{ver}" Publisher="{pub}" />
    <DisplayName>{display}</DisplayName>
    <Description xml:space="preserve">{desc}</Description>
    <Tags>{esc(tags)}</Tags>
    <Categories>{esc(cats)}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{engine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="{repo_url}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Repository" Value="{repo_url}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="{bugs_url}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="{homepage}" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="{brand_color}" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="{brand_theme}" />
    </Properties>
    <Icon>extension/media/icon.png</Icon>
    <License>extension/LICENSE</License>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>
"""


CONTENT_TYPES_XML = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".html" ContentType="text/html" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".py" ContentType="text/x-python" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
  <Override PartName="/extension/LICENSE" ContentType="text/plain" />
</Types>
"""


def main() -> int:
    generate_icon_png(ICON_PNG, 128)
    pkg = json.loads((EXT_DIR / "package.json").read_text(encoding="utf-8"))
    out_name = f"{pkg['name']}-{pkg['version']}.vsix"
    DIST_DIR.mkdir(parents=True, exist_ok=True)
    out_path = DIST_DIR / out_name

    files_to_pack: list[tuple[Path, str]] = [
        (EXT_DIR / "package.json", "extension/package.json"),
        (EXT_DIR / "extension.js", "extension/extension.js"),
        (EXT_DIR / "README.md", "extension/README.md"),
        (EXT_DIR / "CHANGELOG.md", "extension/CHANGELOG.md"),
        (EXT_DIR / "PRIVACY.md", "extension/PRIVACY.md"),
        (EXT_DIR / "LICENSE", "extension/LICENSE"),
    ]
    for f in sorted((EXT_DIR / "media").iterdir()):
        if f.is_file():
            files_to_pack.append((f, f"extension/media/{f.name}"))
    if (EXT_DIR / "lib").exists():
        for f in sorted((EXT_DIR / "lib").iterdir()):
            if f.is_file() and f.suffix == ".js":
                files_to_pack.append((f, f"extension/lib/{f.name}"))
    for f in sorted((REPO_DIR / "backend").iterdir()):
        if f.is_file() and (f.suffix == ".py" or f.name in {"rates.json", "report-schema.json"}):
            files_to_pack.append((f, f"extension/backend/{f.name}"))
    for f in sorted((REPO_DIR / "static").iterdir()):
        if f.is_file() and f.suffix in (".html", ".css", ".js"):
            files_to_pack.append((f, f"extension/static/{f.name}"))

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", CONTENT_TYPES_XML.encode("utf-8"))
        zf.writestr("extension.vsixmanifest", build_vsix_manifest(pkg).encode("utf-8"))
        for src, arcname in files_to_pack:
            zf.write(src, arcname)

    size_kb = out_path.stat().st_size / 1024
    print(f"Built {out_path} ({size_kb:.1f} KB, {len(files_to_pack)} extension files)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
