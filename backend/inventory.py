"""
Device-wide AI models & runtimes inventory scanner.
Read-only, zero external dependencies, strictly skips credentials/auth/key files.

Discovers:
  1. Local model weights & runtimes on disk (G:\\ai, custom HuggingFace/Ollama/LM Studio folders)
  2. Models used in local history/logs (Antigravity cache + recent DBs, Codex sessions, Qwen usage_record)
  3. Models configured/cataloged in installed tools (T3 Code manifest, Codex models_cache, MiniMax config)
  4. Summary status of installed AI coding agents/tools in user home
"""

from __future__ import annotations

import datetime
import json
import os
import re
import stat
import time
from pathlib import Path
from typing import Any

from backend.scanner import (
    HOME,
    T3_AG_CACHE,
    T3_USERDATA,
    collect_report,
    fmt_tz_label,
    get_local_tz,
    load_enum_map,
    load_rates,
    resolve_rate,
)

T3_MANIFEST = T3_USERDATA / "model-manifest.json"
CODEX_MODELS_CACHE = HOME / ".codex" / "models_cache.json"
MINIMAX_CONFIG = HOME / ".minimax" / "config.yaml"
QWEN_USAGE = HOME / ".qwen" / "usage_record.jsonl"

WEIGHT_EXTS = (".gguf", ".safetensors", ".onnx", ".pt", ".pth", ".bin")


def _fmt_size(num_bytes: int) -> str:
    if num_bytes >= 1024**3:
        return f"{num_bytes / (1024**3):.2f} GB"
    if num_bytes >= 1024**2:
        return f"{num_bytes / (1024**2):.1f} MB"
    if num_bytes >= 1024:
        return f"{num_bytes / 1024:.0f} KB"
    return f"{num_bytes} B"


def _iso_date_from_ms(ms: int | None, tz: datetime.timezone) -> str:
    if not ms:
        return ""
    try:
        return datetime.datetime.fromtimestamp(ms / 1000.0, tz=tz).strftime("%Y-%m-%d")
    except Exception:
        return ""


def _price_hint(model: str, rate_doc: dict[str, Any]) -> str:
    r = resolve_rate(model, rate_doc)
    if not r:
        return ""
    in_m = r["in"] * 1e6
    out_m = r["out"] * 1e6
    return f"${in_m:.2f} / ${out_m:.2f} /M"


_SHARD = re.compile(r"^(.+?)[._-](\d+)-of-(\d+)$", re.I)
_SKIP_DIRS = {".git", ".venv", "node_modules", "__pycache__", "llama.cpp", "blobs", ".locks"}
_MIN_WEIGHT = 10 * 1024 * 1024
_IS_JUNCTION = getattr(os.path, "isjunction", None)


def _model_roots() -> list[tuple[str, Path]]:
    roots = [("LM Studio", HOME / ".lmstudio")]
    hf_home = Path(os.environ.get("HF_HOME") or HOME / ".cache" / "huggingface")
    if os.environ.get("HF_HUB_CACHE"):
        roots.append(("HuggingFace", Path(os.environ["HF_HUB_CACHE"])))
    roots.extend([("HuggingFace", hf_home / "hub"), ("HuggingFace", HOME / ".cache" / "huggingface" / "hub")])
    for entry in os.environ.get("AI_USES_REPORT_MODEL_DIRS", "").split(os.pathsep):
        if entry.strip():
            roots.append(("Local Weights", Path(entry.strip()).expanduser()))
    if os.name == "nt":
        roots.extend(("Local Weights", Path(f"{drive}:\\{sub}"))
                     for drive in "CDEFG" for sub in ("ai", "models", "LMStudio", "GGUF"))
    else:
        roots.extend(("Local Weights", HOME / sub) for sub in ("ai", "models"))
    return roots


def _weight_groups(folder: Path, filenames: list[str], tool: str):
    """A shard set is one model. Unrelated files in the same folder stay separate."""
    groups = {}
    indexed = {}
    filenames.sort()
    for name in filenames:
        if not name.lower().endswith((".safetensors.index.json", ".bin.index.json")):
            continue
        try:
            index = folder / name
            if index.stat().st_size > 8 * 1024**2:
                continue
            weights = json.loads(index.read_text(encoding="utf-8"))["weight_map"]
            base = name.removesuffix(".index.json")
            parts = {part for part in weights.values() if isinstance(part, str)}
            for part in parts:
                indexed[part] = (Path(base).stem, len(parts))
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            continue  # Filename-based shard grouping still works without a valid index.
    for filename in filenames:
        file = folder / filename
        ext = file.suffix.lower()
        if ext not in WEIGHT_EXTS or (tool == "LM Studio" and ext not in (".gguf", ".safetensors")):
            continue
        shard = _SHARD.match(file.stem)
        stem = shard[1] if shard else file.stem
        total = int(shard[3]) if shard else 0
        if filename in indexed:
            stem, total = indexed[filename]
        try:
            st = file.stat()  # HF snapshots often link individual files to shared blobs.
            if not stat.S_ISREG(st.st_mode) or (not total and st.st_size < _MIN_WEIGHT):
                continue
            identity = (st.st_dev, st.st_ino) if st.st_ino else file.resolve()
        except (OSError, RuntimeError):
            continue
        groups.setdefault((stem, ext, total), []).append((file, identity, st.st_size, st.st_mtime))
    return groups


def _scan_local_weights(tz: datetime.timezone, warnings: list[str]) -> tuple[list[dict[str, Any]], int]:
    items: list[dict[str, Any]] = []
    disk_bytes_total = 0
    seen_blobs: set[str] = set()
    seen_manifests: set[str] = set()

    # 1) Ollama manifests (v2 and legacy); shared layers occupy disk only once.
    ollama_models_root = Path(os.environ.get("OLLAMA_MODELS") or HOME / ".ollama" / "models")
    blobs_dir = ollama_models_root / "blobs"
    for manifest_root in (ollama_models_root / "manifests-v2", ollama_models_root / "manifests"):
        if not manifest_root.exists():
            continue
        for f in sorted(manifest_root.rglob("*")):
            if not f.is_file():
                continue
            try:
                rel_parts = f.relative_to(manifest_root).parts
                if len(rel_parts) >= 2:
                    model_id = "/".join(rel_parts[:-1]) + ":" + rel_parts[-1]
                else:
                    model_id = f.name
                if model_id in seen_manifests:
                    continue
                data = json.loads(f.read_text(encoding="utf-8", errors="replace"))
                layers = data.get("layers") or []
                declared_bytes = sum(int(ly.get("size") or 0) for ly in layers if isinstance(ly, dict))
                present_bytes = 0
                all_present = bool(layers)
                selected_blobs = {}
                for ly in layers:
                    digest = str(ly.get("digest") or "")
                    if not re.fullmatch(r"sha256:[A-Za-z0-9_-]+", digest):
                        all_present = False
                        continue
                    if digest not in selected_blobs:
                        blob = blobs_dir / ("sha256-" + digest.split(":", 1)[1])
                        if blob.exists():
                            selected_blobs[digest] = blob.stat().st_size
                            present_bytes += selected_blobs[digest]
                        else:
                            all_present = False
                if all_present and present_bytes > 0:
                    disk_bytes_total += sum(size for key, size in selected_blobs.items() if key not in seen_blobs)
                    seen_blobs.update(selected_blobs)
                    status = "on_disk"
                    status_label = "على القرص"
                    size_bytes = present_bytes
                    note = f"Ollama · ملفات الأوزان موجودة ({_fmt_size(present_bytes)})"
                else:
                    status = "manifest_only"
                    status_label = "Manifest فقط"
                    size_bytes = declared_bytes
                    note = f"تعريف فقط (الأوزان غير موجودة محلياً؛ الحجم المرجعي {_fmt_size(declared_bytes)})"
                seen_manifests.add(model_id)
                mt = int(f.stat().st_mtime * 1000)
                items.append({
                    "id": model_id,
                    "name": model_id.split("/")[-1],
                    "category": "local",
                    "tool": "Ollama",
                    "status": status,
                    "status_label": status_label,
                    "size_bytes": size_bytes,
                    "size_label": _fmt_size(size_bytes) if size_bytes else "—",
                    "on_disk": status == "on_disk",
                    "calls": 0,
                    "tokens": 0,
                    "last_seen": _iso_date_from_ms(mt, tz),
                    "price_label": "محلي",
                    "path": str(f),
                    "note": note,
                })
            except Exception:
                continue

    # 2) Bounded discovery, including HF hub/models--org--repo/snapshots/<revision>.
    seen_dirs: set[Path] = set()
    seen_groups = set()
    seen_files = set()
    for tool, candidate in _model_roots():
        try:
            root = candidate.resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if root == root.parent or root in seen_dirs:
            continue
        for current, dirs, filenames in os.walk(root):
            folder = Path(current)
            if folder in seen_dirs:
                dirs.clear()
                continue
            seen_dirs.add(folder)
            if len(folder.relative_to(root).parts) >= 6:
                dirs.clear()
            else:
                dirs[:] = sorted(d for d in dirs if d.lower() not in _SKIP_DIRS
                                 and not (_IS_JUNCTION and _IS_JUNCTION(folder / d)))
            groups = _weight_groups(folder, filenames, tool)
            if not groups:
                continue
            cfg = {}
            try:
                config = folder / "config.json"
                if config.stat().st_size <= 2 * 1024**2:
                    obj = json.loads(config.read_text(encoding="utf-8"))
                    if isinstance(obj, dict):
                        cfg = obj
            except (OSError, ValueError):
                pass
            repo = next((p[8:].replace("--", "/") for p in reversed(folder.parts) if p.startswith("models--")), "")
            for (stem, ext, total), parts in groups.items():
                size = sum(part[2] for part in parts)
                identity = frozenset(part[1] for part in parts)
                if size < _MIN_WEIGHT or identity in seen_groups:
                    continue
                if total and len(parts) != total:
                    warnings.append(f"مجموعة أوزان غير مكتملة ({len(parts)}/{total}) في {tool}.")
                    continue
                seen_groups.add(identity)
                for _, key, nbytes, _ in parts:
                    if key not in seen_files:
                        disk_bytes_total += nbytes
                        seen_files.add(key)
                name = stem
                if len(groups) == 1:
                    name = str(cfg.get("model_name") or repo or
                               (folder.name if stem in ("model", "pytorch_model") else stem))
                bundled = tool == "LM Studio" and "bundled-models" in str(folder).lower()
                embed = "embed" in stem.lower()
                note = f"{len(parts)} ملف أوزان ({ext})"
                arch = cfg.get("architectures")
                if isinstance(arch, list) and arch:
                    note += f" · {arch[0]}"
                if cfg.get("dtype"):
                    note += f" · {cfg['dtype']}"
                if (folder / "llama.cpp").exists():
                    note += " · يوجد llama.cpp"
                items.append({
                    "id": name,
                    "name": name.split("/")[-1],
                    "category": "local",
                    "tool": tool,
                    "status": "bundled" if bundled else "on_disk",
                    "status_label": "مدمج محلياً" if bundled else "على القرص",
                    "size_bytes": size,
                    "size_label": _fmt_size(size),
                    "on_disk": True,
                    "calls": 0,
                    "tokens": 0,
                    "last_seen": _iso_date_from_ms(int(max(part[3] for part in parts) * 1000), tz),
                    "price_label": "محلي (Embedding)" if embed else "محلي",
                    "path": str(folder if len(parts) > 1 else parts[0][0]),
                    "note": note,
                })
    return items, disk_bytes_total


def _scan_used_models(tz: datetime.timezone, rate_doc: dict[str, Any], tz_offset: float | None,
                      warnings: list[str]) -> list[dict[str, Any]]:
    agg: dict[tuple[str, str], dict[str, Any]] = {}
    global_enums = load_enum_map()

    # 1) Historical Antigravity cache (covers all older DBs instantaneously)
    if T3_AG_CACHE.exists():
        try:
            cache = json.loads(T3_AG_CACHE.read_text(encoding="utf-8", errors="replace"))
            strings = cache.get("strings", [])
            for ent in cache.get("databases", {}).values():
                enum_to_name: dict[int, str] = dict(global_enums)
                for pair in ent.get("m", []):
                    if isinstance(pair, list) and len(pair) == 2:
                        eid, sidx = pair
                        if isinstance(sidx, int) and 0 <= sidx < len(strings) and strings[sidx]:
                            enum_to_name[eid] = strings[sidx]
                for c_rec in ent.get("c", []):
                    if not isinstance(c_rec, list) or len(c_rec) < 10:
                        continue
                    ts_ms = int(c_rec[0] or 0)
                    eid = int(c_rec[9] or 0)
                    if eid in (0, 1050):
                        continue
                    mname = enum_to_name.get(eid) or f"ag-enum-{eid}"
                    toks = int(c_rec[3] or 0) + int(c_rec[4] or 0) + int(c_rec[5] or 0) + int(c_rec[6] or 0)
                    k = ("Antigravity", mname)
                    b = agg.setdefault(k, {"calls": 0, "tokens": 0, "last_ms": 0, "errors": 0, "note": "سجل تاريخي (Antigravity)"})
                    b["calls"] += 1
                    b["tokens"] += toks
                    if ts_ms > b["last_ms"]:
                        b["last_ms"] = ts_ms
        except Exception:
            warnings.append("تعذرت قراءة بعض السجلات التاريخية لـ Antigravity.")

    # 2) Model timestamps come from the full event stream, not the top 50 sessions.
    try:
        rep = collect_report(days=90, provider="all", tz_offset=tz_offset)
        warnings.extend(rep.get("warnings", []))
        for m in rep["models"]["window"]:
            if m["model"] in ("ag-enum-0", "ag-enum-1050"):
                continue
            tool = {"antigravity": "Antigravity", "codex": "Codex", "claude": "Claude Code", "deepseek": "DeepSeek Harness"}.get(m["provider"], m["provider"])
            k = (tool, m["model"])
            previous = agg.get(k, {})
            last_seen = max(m.get("last_seen") or "", _iso_date_from_ms(previous.get("last_ms"), tz))
            agg[k] = {
                "calls": max(m["calls"], previous.get("calls", 0)),
                "tokens": max(m["total_all"], previous.get("tokens", 0)),
                "last_seen": last_seen,
                "errors": 0,
                "note": f"آخر 90 يوم: {m['calls']} استدعاء · كاش {m['cache_hit_pct']:.1f}%",
            }
    except Exception:
        warnings.append("تعذرت قراءة سجل الاستخدام الحديث.")

    # 3) A partial or damaged line must never discard later valid Qwen events.
    if QWEN_USAGE.exists():
        skipped = 0
        try:
            with QWEN_USAGE.open(encoding="utf-8-sig", errors="replace") as stream:
                for line in stream:
                    if not line.strip():
                        continue
                    try:
                        obj = json.loads(line)
                        ts_ms = int(obj.get("timestamp") or 0)
                        if ts_ms and not _iso_date_from_ms(ts_ms, tz):
                            raise ValueError("invalid timestamp")
                        counters = []
                        for mname, md in obj["models"].items():
                            values = tuple(float(md.get(key) or 0) for key in ("requests", "errors", "totalTokens"))
                            if any(not v.is_integer() or not 0 <= v < 2**53 for v in values):
                                raise ValueError("invalid counter")
                            counters.append((mname, *map(int, values)))
                    except (ValueError, TypeError, KeyError, AttributeError, OverflowError):
                        skipped += 1
                        continue
                    for mname, requests, errors, tokens in counters:
                        b = agg.setdefault(("Qwen Code", mname), {"calls": 0, "tokens": 0, "last_ms": 0, "errors": 0})
                        b["calls"] += requests
                        b["errors"] += errors
                        b["tokens"] += tokens
                        b["last_ms"] = max(b["last_ms"], ts_ms)
                        b["note"] = f"{b['calls']} محاولة ({b['errors']} خطأ)" if b["errors"] else f"{b['calls']} طلب"
        except OSError:
            warnings.append("تعذرت قراءة سجل Qwen Code.")
        if skipped:
            warnings.append(f"تجاهلنا {skipped} من السطور التالفة في سجل Qwen Code.")

    items: list[dict[str, Any]] = []
    for (tool, model_id), b in sorted(agg.items(), key=lambda x: (-x[1]["tokens"], -x[1]["calls"], x[0][1])):
        items.append({
            "id": model_id,
            "name": model_id,
            "category": "used",
            "tool": tool,
            "status": "used_err" if (b["tokens"] == 0 and b["errors"] > 0) else "used",
            "status_label": "محاولة فاشلة" if (b["tokens"] == 0 and b["errors"] > 0) else "مُستخدَم",
            "size_bytes": 0,
            "size_label": "",
            "on_disk": False,
            "calls": b["calls"],
            "tokens": b["tokens"],
            "last_seen": b.get("last_seen") or _iso_date_from_ms(b.get("last_ms"), tz),
            "price_label": _price_hint(model_id, rate_doc) or "غير مسعّر",
            "path": "",
            "note": b["note"],
        })
    return items


def _scan_catalog_models(rate_doc: dict[str, Any], tz: datetime.timezone) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []

    # 1) T3 Code model-manifest.json
    if T3_MANIFEST.exists():
        try:
            manifest = json.loads(T3_MANIFEST.read_text(encoding="utf-8", errors="replace")).get("manifest", {})
            updated = str(manifest.get("updatedAt") or "")[:10]
            providers = manifest.get("providers") or {}
            prov_labels = {"codex": "T3 · Codex", "claudeAgent": "T3 · Claude", "antigravity": "T3 · Antigravity"}
            for pk, pv in providers.items():
                if not isinstance(pv, dict):
                    continue
                for m in pv.get("models") or []:
                    if not isinstance(m, dict):
                        continue
                    slug = str(m.get("slug") or m.get("id") or "")
                    if not slug:
                        continue
                    st = str(m.get("status") or "available")
                    items.append({
                        "id": slug,
                        "name": str(m.get("name") or slug),
                        "category": "catalog",
                        "tool": prov_labels.get(pk, f"T3 · {pk}"),
                        "status": "current" if st == "current" else "legacy",
                        "status_label": "حالي" if st == "current" else "إصدار سابق",
                        "size_bytes": 0,
                        "size_label": "",
                        "on_disk": False,
                        "calls": 0,
                        "tokens": 0,
                        "last_seen": updated,
                        "price_label": _price_hint(slug, rate_doc) or "—",
                        "path": str(T3_MANIFEST),
                        "note": f"مدرج في كتالوج T3 Code ({pk})",
                    })
        except Exception:
            pass

    # 2) Codex models_cache.json
    if CODEX_MODELS_CACHE.exists():
        try:
            cmc = json.loads(CODEX_MODELS_CACHE.read_text(encoding="utf-8", errors="replace"))
            fetched = str(cmc.get("fetched_at") or "")[:10]
            for m in cmc.get("models") or []:
                if not isinstance(m, dict):
                    continue
                slug = str(m.get("slug") or "")
                if not slug:
                    continue
                vis = str(m.get("visibility") or "list")
                items.append({
                    "id": slug,
                    "name": str(m.get("display_name") or slug),
                    "category": "catalog",
                    "tool": "Codex Catalog",
                    "status": "current" if vis == "list" else "hidden",
                    "status_label": "ظاهر" if vis == "list" else "مخفي/داخلي",
                    "size_bytes": 0,
                    "size_label": "",
                    "on_disk": False,
                    "calls": 0,
                    "tokens": 0,
                    "last_seen": fetched,
                    "price_label": _price_hint(slug, rate_doc) or "—",
                    "path": str(CODEX_MODELS_CACHE),
                    "note": f"Codex models_cache (visibility={vis})",
                })
        except Exception:
            pass

    # 3) MiniMax config.yaml (strictly model names only, zero secrets/keys)
    if MINIMAX_CONFIG.exists():
        try:
            text = MINIMAX_CONFIG.read_text(encoding="utf-8", errors="replace")
            default_m = ""
            m_def = re.search(r"^defaultModel:\s*(\S+)", text, re.MULTILINE)
            if m_def:
                default_m = m_def.group(1).strip().strip("'\"")
            found_models: set[str] = set()
            for m_order in re.findall(r"^\s*-\s*(MiniMax-[A-Za-z0-9._\-]+)\s*$", text, re.MULTILINE):
                found_models.add(m_order)
            for m_key in re.findall(r"^\s*(MiniMax-[A-Za-z0-9._\-]+):\s*$", text, re.MULTILINE):
                found_models.add(m_key)
            mt = _iso_date_from_ms(int(MINIMAX_CONFIG.stat().st_mtime * 1000), tz)
            for mid in sorted(found_models):
                is_def = default_m.endswith(mid)
                items.append({
                    "id": mid,
                    "name": mid,
                    "category": "catalog",
                    "tool": "MiniMax",
                    "status": "default" if is_def else "current",
                    "status_label": "افتراضي" if is_def else "مُعدّ",
                    "size_bytes": 0,
                    "size_label": "",
                    "on_disk": False,
                    "calls": 0,
                    "tokens": 0,
                    "last_seen": mt,
                    "price_label": _price_hint(mid, rate_doc) or "—",
                    "path": str(MINIMAX_CONFIG),
                    "note": "النموذج الافتراضي في MiniMax" if is_def else "مدرج في إعدادات MiniMax",
                })
        except Exception:
            pass

    return items


def _scan_installed_tools(tz: datetime.timezone) -> list[dict[str, Any]]:
    candidates = [
        ("Antigravity", HOME / ".gemini" / "antigravity"),
        ("Antigravity IDE", HOME / ".gemini" / "antigravity-ide"),
        ("T3 Code", T3_USERDATA),
        ("Codex", HOME / ".codex"),
        ("Ollama", HOME / ".ollama"),
        ("LM Studio", HOME / ".lmstudio"),
        ("Qwen Code", HOME / ".qwen"),
        ("MiniMax", HOME / ".minimax"),
        ("Copilot", HOME / ".copilot"),
        ("Devin", HOME / ".devin"),
        ("Claude", HOME / ".claude"),
        ("Kimi", HOME / ".kimi"),
        ("Manus", HOME / ".manus"),
        ("Windsurf", HOME / ".windsurf"),
        ("Codeium", HOME / ".codeium"),
        ("DSH", HOME / ".dsh"),
    ]
    out = []
    for name, p in candidates:
        if not p.exists():
            continue
        try:
            mt = int(p.stat().st_mtime * 1000)
            # Shallow quick count (no deep walk on 50k windsurf files for instant response!)
            top_items = sum(1 for _ in p.iterdir())
        except OSError:
            continue
        out.append({
            "name": name,
            "path": str(p),
            "items": top_items,
            "updated": _iso_date_from_ms(mt, tz),
        })
    return out


def collect_device_models(tz_offset: float | None = None) -> dict[str, Any]:
    t0 = time.perf_counter()
    tz = get_local_tz(tz_offset)
    now = datetime.datetime.now(tz)
    rate_doc = load_rates()

    warnings: list[str] = []
    local_items, disk_bytes_total = _scan_local_weights(tz, warnings)
    used_items = _scan_used_models(tz, rate_doc, tz_offset, warnings)
    catalog_items = _scan_catalog_models(rate_doc, tz)
    tools = _scan_installed_tools(tz)

    all_items = local_items + used_items + catalog_items
    unique_ids = {it["id"].lower() for it in all_items}
    all_tools = sorted({it["tool"] for it in all_items})

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "tz_label": fmt_tz_label(tz),
        "scan_ms": elapsed_ms,
        "warnings": warnings,
        "summary": {
            "total_entries": len(all_items),
            "unique_models": len(unique_ids),
            "local_count": len(local_items),
            "local_on_disk": sum(1 for x in local_items if x["on_disk"]),
            "local_disk_bytes": disk_bytes_total,
            "local_disk_label": _fmt_size(disk_bytes_total),
            "manifest_only_count": sum(x["status"] == "manifest_only" for x in local_items),
            "used_count": sum(x["status"] == "used" for x in used_items),
            "failed_count": sum(x["status"] == "used_err" for x in used_items),
            "catalog_count": len(catalog_items),
            "tools_count": len(tools),
        },
        "available_tools": all_tools,
        "installed_tools": tools,
        "items": all_items,
    }
