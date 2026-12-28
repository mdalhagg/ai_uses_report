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


def _scan_local_weights(tz: datetime.timezone) -> tuple[list[dict[str, Any]], int]:
    items: list[dict[str, Any]] = []
    disk_bytes_total = 0

    # 1) Ollama manifests (v2 and legacy)
    ollama_models_root = HOME / ".ollama" / "models"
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
                data = json.loads(f.read_text(encoding="utf-8", errors="replace"))
                layers = data.get("layers") or []
                declared_bytes = sum(int(ly.get("size") or 0) for ly in layers if isinstance(ly, dict))
                present_bytes = 0
                all_present = True
                for ly in layers:
                    digest = str(ly.get("digest") or "")
                    if digest.startswith("sha256:"):
                        blob = blobs_dir / ("sha256-" + digest.split(":", 1)[1])
                        if blob.exists():
                            present_bytes += blob.stat().st_size
                        else:
                            all_present = False
                if all_present and present_bytes > 0:
                    disk_bytes_total += present_bytes
                    status = "on_disk"
                    status_label = "على القرص"
                    size_bytes = present_bytes
                    note = f"Ollama · ملفات الأوزان موجودة ({_fmt_size(present_bytes)})"
                else:
                    status = "manifest_only"
                    status_label = "Manifest فقط"
                    size_bytes = declared_bytes
                    note = f"تعريف فقط (الأوزان غير موجودة محلياً؛ الحجم المرجعي {_fmt_size(declared_bytes)})"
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

    # 2) LM Studio GGUF / safetensors (> 10 MB)
    lms_root = HOME / ".lmstudio"
    if lms_root.exists():
        seen_lms: set[str] = set()
        for ext in ("*.gguf", "*.safetensors"):
            for f in sorted(lms_root.rglob(ext)):
                if not f.is_file():
                    continue
                try:
                    sz = f.stat().st_size
                except OSError:
                    continue
                if sz < 10 * 1024 * 1024:
                    continue
                fp = str(f)
                if fp in seen_lms:
                    continue
                seen_lms.add(fp)
                disk_bytes_total += sz
                is_bundled = "bundled-models" in fp.lower()
                is_embed = "embed" in f.name.lower()
                mt = int(f.stat().st_mtime * 1000)
                items.append({
                    "id": f.stem,
                    "name": f.parent.name if f.parent.name else f.stem,
                    "category": "local",
                    "tool": "LM Studio",
                    "status": "bundled" if is_bundled else "on_disk",
                    "status_label": "مدمج محلياً" if is_bundled else "على القرص",
                    "size_bytes": sz,
                    "size_label": _fmt_size(sz),
                    "on_disk": True,
                    "calls": 0,
                    "tokens": 0,
                    "last_seen": _iso_date_from_ms(mt, tz),
                    "price_label": "محلي (Embedding)" if is_embed else "محلي",
                    "path": fp,
                    "note": "نموذج تضمين (Embeddings) مدمج مع LM Studio" if is_embed else "نموذج محلي في LM Studio",
                })

    # 3) Standalone local model folders (G:\ai, HF_HOME, ~/.cache/huggingface/hub)
    candidate_roots: list[tuple[str, Path]] = []
    for drv_letter in ("C", "D", "E", "F", "G"):
        for sub in ("ai", "AI", "models", "LMStudio", "GGUF"):
            p = Path(f"{drv_letter}:\\{sub}")
            if p.exists() and str(p).lower() not in {str(x[1]).lower() for x in candidate_roots}:
                candidate_roots.append(("Local Weights", p))
    hf_env = os.environ.get("HF_HOME")
    if hf_env:
        hf_p = Path(hf_env) / "hub"
        if hf_p.exists():
            candidate_roots.append(("HuggingFace", hf_p))
    hf_default = HOME / ".cache" / "huggingface" / "hub"
    if hf_default.exists():
        candidate_roots.append(("HuggingFace", hf_default))

    # Avoid scanning huge unrelated root/system folders; only check direct dir or depth 2 for config.json + weights
    seen_dirs: set[str] = set()
    for tool_label, root in candidate_roots:
        check_dirs = [root]
        try:
            for child in sorted(root.iterdir()):
                if child.is_dir() and child.name.lower() not in ("llama.cpp", ".git", "__pycache__"):
                    check_dirs.append(child)
        except OSError:
            continue

        for d in check_dirs:
            norm = str(d.resolve()).lower()
            if norm in seen_dirs:
                continue
            try:
                direct_files = [f for f in d.iterdir() if f.is_file()]
            except OSError:
                continue
            weights = [f for f in direct_files if f.suffix.lower() in WEIGHT_EXTS and f.stat().st_size >= 10 * 1024 * 1024]
            if not weights:
                continue
            seen_dirs.add(norm)
            tot_bytes = sum(f.stat().st_size for f in weights)
            disk_bytes_total += tot_bytes
            cfg_path = d / "config.json"
            model_name = d.name
            arch_note = f"{len(weights)} ملف أوزان ({weights[0].suffix.lower()})"
            if cfg_path.exists():
                try:
                    cfg = json.loads(cfg_path.read_text(encoding="utf-8", errors="replace"))
                    if cfg.get("model_name"):
                        model_name = str(cfg["model_name"])
                    arch = (cfg.get("architectures") or [""])[0]
                    dtype = cfg.get("dtype") or ""
                    if arch or dtype:
                        arch_note = f"{arch} · {dtype}".strip(" ·")
                except Exception:
                    pass
            has_llama = (d / "llama.cpp").exists()
            if has_llama:
                arch_note += " · يوجد llama.cpp"
            mt = int(max(f.stat().st_mtime for f in weights) * 1000)
            items.append({
                "id": model_name,
                "name": model_name.split("/")[-1],
                "category": "local",
                "tool": tool_label,
                "status": "on_disk",
                "status_label": "على القرص",
                "size_bytes": tot_bytes,
                "size_label": _fmt_size(tot_bytes),
                "on_disk": True,
                "calls": 0,
                "tokens": 0,
                "last_seen": _iso_date_from_ms(mt, tz),
                "price_label": "محلي",
                "path": str(d),
                "note": arch_note,
            })

    return items, disk_bytes_total


def _scan_used_models(tz: datetime.timezone, rate_doc: dict[str, Any]) -> list[dict[str, Any]]:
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
            pass

    # 2) Recent live Antigravity + Codex (last 90 days) — merge/override with fresher counts
    try:
        rep = collect_report(days=90, provider="all")
        for m in rep["models"]["window"]:
            if m["model"] in ("ag-enum-0", "ag-enum-1050"):
                continue
            tool = "Antigravity" if m["provider"] == "antigravity" else "Codex"
            k = (tool, m["model"])
            # Estimate last seen from sessions
            last_day = ""
            for s in rep["sessions"]["window"]:
                if m["model"] in s["models"] and s["provider"] == m["provider"]:
                    d_max = max(s["days"]) if s["days"] else ""
                    if d_max > last_day:
                        last_day = d_max
            last_ms = 0
            if last_day:
                last_ms = int(datetime.datetime.fromisoformat(last_day).replace(tzinfo=tz).timestamp() * 1000)

            b = agg.get(k)
            if b is None or m["total_all"] > b["tokens"] or last_ms > b["last_ms"]:
                agg[k] = {
                    "calls": max(m["calls"], b["calls"] if b else 0),
                    "tokens": max(m["total_all"], b["tokens"] if b else 0),
                    "last_ms": max(last_ms, b["last_ms"] if b else 0),
                    "errors": 0,
                    "note": f"آخر 90 يوم: {m['calls']} استدعاء · كاش {m['cache_hit_pct']:.1f}%",
                }
    except Exception:
        pass

    # 3) Qwen Code usage_record.jsonl
    if QWEN_USAGE.exists():
        try:
            for line in QWEN_USAGE.read_text(encoding="utf-8", errors="replace").splitlines():
                if not line.strip():
                    continue
                obj = json.loads(line)
                ts_ms = int(obj.get("timestamp") or 0)
                for mname, md in (obj.get("models") or {}).items():
                    if not isinstance(md, dict):
                        continue
                    k = ("Qwen Code", mname)
                    b = agg.setdefault(k, {"calls": 0, "tokens": 0, "last_ms": 0, "errors": 0, "note": ""})
                    reqs = int(md.get("requests") or 0)
                    errs = int(md.get("errors") or 0)
                    toks = int(md.get("totalTokens") or 0)
                    b["calls"] += reqs
                    b["errors"] += errs
                    b["tokens"] += toks
                    if ts_ms > b["last_ms"]:
                        b["last_ms"] = ts_ms
                    b["note"] = f"{b['calls']} محاولة ({b['errors']} خطأ)" if b["errors"] else f"{b['calls']} طلب"
        except Exception:
            pass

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
            "last_seen": _iso_date_from_ms(b["last_ms"], tz),
            "price_label": _price_hint(model_id, rate_doc) or "غير مسعّر",
            "path": "",
            "note": b["note"],
        })
    return items


def _scan_catalog_models(rate_doc: dict[str, Any]) -> list[dict[str, Any]]:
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
            mt = _iso_date_from_ms(int(MINIMAX_CONFIG.stat().st_mtime * 1000), get_local_tz())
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

    local_items, disk_bytes_total = _scan_local_weights(tz)
    used_items = _scan_used_models(tz, rate_doc)
    catalog_items = _scan_catalog_models(rate_doc)
    tools = _scan_installed_tools(tz)

    all_items = local_items + used_items + catalog_items
    unique_ids = {it["id"].lower() for it in all_items}
    all_tools = sorted({it["tool"] for it in all_items})

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "tz_label": fmt_tz_label(tz),
        "scan_ms": elapsed_ms,
        "summary": {
            "total_entries": len(all_items),
            "unique_models": len(unique_ids),
            "local_count": len(local_items),
            "local_on_disk": sum(1 for x in local_items if x["on_disk"]),
            "local_disk_bytes": disk_bytes_total,
            "local_disk_label": _fmt_size(disk_bytes_total),
            "used_count": len(used_items),
            "catalog_count": len(catalog_items),
            "tools_count": len(tools),
        },
        "available_tools": all_tools,
        "installed_tools": tools,
        "items": all_items,
    }
