"""
Local LLM token usage scanner for Antigravity, T3 Code, and Codex.
Zero external dependencies — Python stdlib only (3.15+ includes zstd).
"""

from __future__ import annotations

import csv
import datetime
import glob
import io
import json
import os
import re
import sqlite3
import time
import urllib.parse
from pathlib import Path
from typing import Any

try:
    from compression import zstd as _zstd
except Exception:
    _zstd = None

HOME = Path.home()
T3_USERDATA = HOME / ".t3" / "userdata"
T3_AG_CACHE = T3_USERDATA / "usage-antigravity-cache-v1.json"
T3_RATES_FILE = T3_USERDATA / "usage-model-rates.json"
T3_STATE_DB = T3_USERDATA / "statev2.sqlite"

SEED_ENUM_MAP: dict[int, str] = {
    342: "gpt-oss-120b-medium",
    1026: "claude-opus-4-6-thinking",
    1035: "claude-sonnet-4-6",
    1071: "gemini-3.6-flash",
    1264: "gemini-3.6-flash",
    1298: "gemini-3.7-flash",
    1299: "gemini-3.7-flash",
    1318: "gemini-3.8-flash",
    1319: "gemini-3.8-flash",
    1525: "gemini-4-hydrogen",
    1526: "gemini-4-hydrogen",
    1527: "gemini-4-hydrogen",
    1528: "gemini-4-hydrogen",
    1531: "gemini-4-hydrogen-tiered-xhigh",
    1559: "gemini-4-helium",
}

MODEL_HINT_RE = re.compile(rb"(?:gemini|claude|gpt)-[a-z0-9.\-]+")


def get_local_tz(tz_offset_hours: float | None = None) -> datetime.timezone:
    if tz_offset_hours is not None:
        return datetime.timezone(datetime.timedelta(hours=tz_offset_hours))
    local_offset = datetime.datetime.now().astimezone().utcoffset()
    if local_offset is None:
        local_offset = datetime.timedelta(0)
    return datetime.timezone(local_offset)


def fmt_tz_label(tz: datetime.timezone) -> str:
    off = tz.utcoffset(None) or datetime.timedelta(0)
    total_min = int(off.total_seconds() // 60)
    sign = "+" if total_min >= 0 else "-"
    total_min = abs(total_min)
    return f"UTC{sign}{total_min // 60:02d}:{total_min % 60:02d}"


def day_of_ms(ms: int, tz: datetime.timezone) -> str:
    return datetime.datetime.fromtimestamp(ms / 1000.0, tz=tz).strftime("%Y-%m-%d")


def hour_of_ms(ms: int, tz: datetime.timezone) -> int:
    return datetime.datetime.fromtimestamp(ms / 1000.0, tz=tz).hour


def iso_to_ms(s: str | None) -> int | None:
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)
    except Exception:
        return None


# ---- Protobuf wire decoder ----

def parse_pb(buf: bytes) -> list[tuple[int, int, Any]] | None:
    i = 0
    n = len(buf)
    out: list[tuple[int, int, Any]] = []
    while i < n:
        key = 0
        shift = 0
        while i < n:
            b = buf[i]
            i += 1
            key |= (b & 0x7F) << shift
            if not (b & 0x80):
                break
            shift += 7
            if shift > 63:
                return None
        field = key >> 3
        wt = key & 7
        if field == 0:
            return None
        if wt == 0:
            val = 0
            shift = 0
            while i < n:
                b = buf[i]
                i += 1
                val |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
                if shift > 70:
                    return None
            out.append((field, wt, val))
        elif wt == 1:
            if i + 8 > n:
                return None
            out.append((field, wt, buf[i : i + 8]))
            i += 8
        elif wt == 2:
            ln = 0
            shift = 0
            while i < n:
                b = buf[i]
                i += 1
                ln |= (b & 0x7F) << shift
                if not (b & 0x80):
                    break
                shift += 7
                if shift > 35:
                    return None
            if i + ln > n:
                return None
            out.append((field, wt, buf[i : i + ln]))
            i += ln
        elif wt == 5:
            if i + 4 > n:
                return None
            out.append((field, wt, buf[i : i + 4]))
            i += 4
        else:
            return None
    return out


def pb_dict(buf: bytes) -> dict[int, list[tuple[int, Any]]]:
    p = parse_pb(buf)
    if p is None:
        return {}
    d: dict[int, list[tuple[int, Any]]] = {}
    for f, wt, v in p:
        d.setdefault(f, []).append((wt, v))
    return d


def pb_int(d: dict[int, list[tuple[int, Any]]], f: int, default: int = 0) -> int:
    xs = d.get(f)
    if not xs:
        return default
    return int(xs[0][1]) if xs[0][0] == 0 else default


def pb_str(d: dict[int, list[tuple[int, Any]]], f: int, default: str = "") -> str:
    xs = d.get(f)
    if not xs or xs[0][0] != 2:
        return default
    try:
        return xs[0][1].decode("utf-8")
    except Exception:
        return default


def pb_ts_ms(d: dict[int, list[tuple[int, Any]]], f: int) -> int | None:
    xs = d.get(f)
    if not xs or xs[0][0] != 2:
        return None
    sub = pb_dict(xs[0][1])
    sec = pb_int(sub, 1, 0)
    nanos = pb_int(sub, 2, 0)
    if sec < 1500000000 or sec > 2500000000:
        return None
    return sec * 1000 + nanos // 1_000_000


def sqlite_ro_uri(p: Path) -> str:
    posix = str(p.resolve()).replace("\\", "/")
    return "file:" + urllib.parse.quote(posix, safe=":/") + "?mode=ro"


# ---- Runtime cache / rates loaders ----

def load_enum_map() -> dict[int, str]:
    enum_map = dict(SEED_ENUM_MAP)
    if not T3_AG_CACHE.exists():
        return enum_map
    try:
        with T3_AG_CACHE.open("r", encoding="utf-8", errors="replace") as f:
            cache = json.load(f)
        strings = cache.get("strings", [])
        for ent in cache.get("databases", {}).values():
            for pair in ent.get("m", []):
                if isinstance(pair, list) and len(pair) == 2:
                    eid, sidx = pair
                    if isinstance(eid, int) and isinstance(sidx, int) and 0 <= sidx < len(strings):
                        if eid not in enum_map and strings[sidx]:
                            enum_map[eid] = strings[sidx]
    except Exception:
        pass
    return enum_map


def load_rates() -> dict[str, dict[str, Any]]:
    if not T3_RATES_FILE.exists():
        return {}
    try:
        with T3_RATES_FILE.open("r", encoding="utf-8", errors="replace") as f:
            return json.load(f).get("document", {})
    except Exception:
        return {}


def resolve_rate(model: str, doc: dict[str, Any]) -> dict[str, Any] | None:
    if not doc:
        return None
    candidates = [model, f"gemini/{model}", f"openai/{model}", f"anthropic/{model}"]
    m_base = re.sub(r"-tiered-(?:low|medium|high|xhigh)$", "", model)
    if m_base != model:
        candidates.extend([m_base, f"gemini/{m_base}", f"openai/{m_base}"])
    for cand in (model, m_base):
        m_stripped = re.sub(r"^(gemini)-\d+-", r"\1-", cand)
        if m_stripped != cand:
            candidates.extend([f"gemini/{m_stripped}", m_stripped, f"gemini/{cand}-eap"])
    for key in candidates:
        entry = doc.get(key)
        if isinstance(entry, dict) and entry.get("input_cost_per_token") is not None:
            return {
                "key": key,
                "in": float(entry.get("input_cost_per_token") or 0),
                "cache": float(entry.get("cache_read_input_token_cost") or 0),
                "cw": float(entry.get("cache_creation_input_token_cost") or 0),
                "out": float(entry.get("output_cost_per_token") or 0),
                "in_200k": entry.get("input_cost_per_token_above_200k_tokens"),
                "cache_200k": entry.get("cache_read_input_token_cost_above_200k_tokens"),
                "out_200k": entry.get("output_cost_per_token_above_200k_tokens"),
            }
    return None


def price_record(
    rec: dict[str, Any],
    rate_cache: dict[str, dict[str, Any] | None],
    doc: dict[str, Any],
) -> tuple[float | None, float | None]:
    model = rec["model"]
    if model not in rate_cache:
        rate_cache[model] = resolve_rate(model, doc)
    r = rate_cache[model]
    if not r:
        return (None, None)
    prompt_total = rec["uncached"] + rec["cached"] + rec["cache_write"]
    in_p = float(r["in_200k"]) if (r["in_200k"] and prompt_total > 200_000) else r["in"]
    ca_p = float(r["cache_200k"]) if (r["cache_200k"] and prompt_total > 200_000) else r["cache"]
    out_p = float(r["out_200k"]) if (r["out_200k"] and prompt_total > 200_000) else r["out"]
    cost = rec["uncached"] * in_p + rec["cached"] * ca_p + rec["cache_write"] * r["cw"] + rec["output"] * out_p
    savings = rec["cached"] * max(0.0, in_p - ca_p)
    return (cost, savings)


def load_session_titles() -> dict[str, str]:
    """Best-effort lookup of human-readable T3 thread titles by native session id."""
    titles: dict[str, str] = {}
    if not T3_STATE_DB.exists():
        return titles
    con = None
    try:
        con = sqlite3.connect(sqlite_ro_uri(T3_STATE_DB), uri=True, timeout=1.5)
        cur = con.cursor()
        thread_titles = {
            r[0]: str(r[1])
            for r in cur.execute(
                "SELECT thread_id, title FROM orchestration_v2_projection_threads WHERE title IS NOT NULL"
            ).fetchall()
        }
        for tid, payload_json in cur.execute(
            "SELECT thread_id, payload_json FROM orchestration_v2_projection_provider_threads WHERE payload_json IS NOT NULL"
        ).fetchall():
            title = thread_titles.get(tid)
            if not title:
                continue
            try:
                pl = json.loads(payload_json)
            except Exception:
                continue
            ref = pl.get("nativeThreadRef")
            if isinstance(ref, dict) and isinstance(ref.get("nativeId"), str) and ref["nativeId"]:
                titles[ref["nativeId"].lower()] = title
            for field in ("nativeThreadId", "providerThreadId", "externalThreadId", "id"):
                val = pl.get(field)
                if isinstance(val, str) and val:
                    m = re.search(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", val.lower())
                    if m:
                        titles[m.group(1)] = title
    except Exception:
        pass
    finally:
        if con is not None:
            con.close()
    return titles


# ---- Source discovery ----

def discover_antigravity_dirs() -> list[tuple[str, Path]]:
    dirs: list[tuple[str, Path]] = [
        ("antigravity-desktop", HOME / ".gemini" / "antigravity" / "conversations"),
        ("antigravity-ide", HOME / ".gemini" / "antigravity-ide" / "conversations"),
        ("antigravity-cli", HOME / ".gemini" / "antigravity-cli" / "conversations"),
        ("antigravity-acp", HOME / ".gemini" / "antigravity-acp" / "conversations"),
    ]
    t3_pattern = str(T3_USERDATA / "providers" / "antigravity" / "*" / "antigravity-acp" / "conversations")
    for match in sorted(glob.glob(t3_pattern)):
        dirs.append(("antigravity-t3", Path(match)))
    return [(lbl, p) for lbl, p in dirs if p.exists()]


def list_sources_status() -> list[dict[str, Any]]:
    status = []
    for label, p in discover_antigravity_dirs():
        try:
            cnt = sum(1 for _ in p.glob("*.db"))
        except OSError:
            cnt = 0
        status.append({"label": label, "path": str(p), "files": cnt, "available": True})
    for label, p in [
        ("codex-sessions", HOME / ".codex" / "sessions"),
        ("codex-archived", HOME / ".codex" / "archived_sessions"),
    ]:
        exists = p.exists()
        cnt = 0
        if exists:
            for _, _, fnames in os.walk(p):
                cnt += sum(1 for f in fnames if f.endswith((".jsonl", ".jsonl.zst")))
        status.append({"label": label, "path": str(p), "files": cnt, "available": exists})
    return status


# ---- Scanners ----

def scan_antigravity(
    cutoff_day: str,
    cutoff_mtime: float,
    tz: datetime.timezone,
    enum_map: dict[int, str],
) -> tuple[list[dict[str, Any]], list[str]]:
    records: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    warnings: list[str] = []

    for label, d in discover_antigravity_dirs():
        try:
            db_paths = sorted(d.glob("*.db"))
        except OSError:
            continue
        for db_path in db_paths:
            try:
                wal_path = Path(str(db_path) + "-wal")
                wal_sz = wal_path.stat().st_size if wal_path.exists() else 0
                wal_mt = wal_path.stat().st_mtime if wal_sz > 0 else 0.0
                if max(db_path.stat().st_mtime, wal_mt) < cutoff_mtime:
                    continue
            except OSError:
                continue

            con = None
            try:
                con = sqlite3.connect(sqlite_ro_uri(db_path), uri=True, timeout=2.0)
                cur = con.cursor()
                hints: list[str] | None = None
                session_id = db_path.stem
                for (meta,) in cur.execute("SELECT metadata FROM steps WHERE metadata IS NOT NULL").fetchall():
                    md = pb_dict(meta)
                    if 9 not in md or md[9][0][0] != 2:
                        continue
                    u = pb_dict(md[9][0][1])
                    if not any(k in u for k in (2, 3, 4, 5)):
                        continue
                    ts_ms = (
                        pb_ts_ms(md, 7)
                        or pb_ts_ms(md, 8)
                        or pb_ts_ms(md, 32)
                        or pb_ts_ms(md, 6)
                        or pb_ts_ms(md, 1)
                    )
                    if not ts_ms:
                        continue
                    day = day_of_ms(ts_ms, tz)
                    if day < cutoff_day:
                        continue
                    rid11, rid12, rid7 = pb_str(u, 11), pb_str(u, 12), pb_str(u, 7)
                    dids = [
                        k for k in (
                            f"ag:11:{rid11}" if rid11 else "",
                            f"ag:12:{rid12}" if rid12 else "",
                            f"ag:7:{rid7}" if rid7 else "",
                        ) if k
                    ]
                    if dids and any(k in seen_ids for k in dids):
                        continue
                    for k in dids:
                        seen_ids.add(k)

                    enum_id = pb_int(u, 1, 0)
                    model = enum_map.get(enum_id)
                    if not model:
                        if hints is None:
                            hints = []
                            try:
                                for (b,) in cur.execute("SELECT data FROM gen_metadata LIMIT 3").fetchall():
                                    if b:
                                        hints.extend(m.decode("ascii", "ignore") for m in MODEL_HINT_RE.findall(b.lower()))
                            except Exception:
                                pass
                        model = hints[0] if hints else f"ag-enum-{enum_id}"

                    records.append({
                        "provider": "antigravity",
                        "source": label,
                        "session": session_id,
                        "ts_ms": ts_ms,
                        "day": day,
                        "hour": hour_of_ms(ts_ms, tz),
                        "model": model,
                        "uncached": pb_int(u, 2, 0),
                        "cached": pb_int(u, 5, 0),
                        "cache_write": pb_int(u, 4, 0),
                        "output": pb_int(u, 3, 0),
                        "reasoning": pb_int(u, 9, 0),
                    })
            except sqlite3.Error as ex:
                warnings.append(f"تعذرت قراءة {db_path.name}: {ex}")
            finally:
                if con is not None:
                    con.close()

    return records, warnings


def scan_codex(
    cutoff_day: str,
    cutoff_mtime: float,
    tz: datetime.timezone,
) -> tuple[list[dict[str, Any]], list[str]]:
    records: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, tuple[int, ...]]] = set()
    warnings: list[str] = []

    for base in (HOME / ".codex" / "sessions", HOME / ".codex" / "archived_sessions"):
        if not base.exists():
            continue
        for root, _, fnames in os.walk(base):
            for fn in fnames:
                is_zst = fn.endswith(".jsonl.zst")
                if not (fn.endswith(".jsonl") or is_zst):
                    continue
                if is_zst and _zstd is None:
                    continue
                p = Path(root) / fn
                try:
                    if p.stat().st_mtime < cutoff_mtime:
                        continue
                except OSError:
                    continue

                model = "unknown"
                session_id = fn
                prev_total: tuple[int, ...] | None = None
                try:
                    opener = (
                        _zstd.open(p, "rt", encoding="utf-8", errors="replace")
                        if is_zst and _zstd is not None
                        else p.open("r", encoding="utf-8", errors="replace")
                    )
                    with opener as f:
                        for line in f:
                            try:
                                obj = json.loads(line)
                            except Exception:
                                continue
                            t = obj.get("type")
                            pl = obj.get("payload")
                            if not isinstance(pl, dict):
                                continue
                            if t == "session_meta":
                                session_id = pl.get("id") or session_id
                            elif t == "turn_context" and pl.get("model"):
                                model = str(pl["model"])
                            elif t == "event_msg" and pl.get("type") == "token_count":
                                info = pl.get("info")
                                if not isinstance(info, dict):
                                    continue
                                tot = info.get("total_token_usage")
                                last = info.get("last_token_usage")
                                if not isinstance(tot, dict) or not isinstance(last, dict):
                                    continue
                                tot_sig = (
                                    int(tot.get("input_tokens") or 0),
                                    int(tot.get("cached_input_tokens") or 0),
                                    int(tot.get("cache_write_input_tokens") or 0),
                                    int(tot.get("output_tokens") or 0),
                                    int(tot.get("reasoning_output_tokens") or 0),
                                )
                                if tot_sig == prev_total:
                                    continue
                                if prev_total is None:
                                    d_in, d_ca, d_cw, d_out, d_re = tot_sig
                                else:
                                    d_in = tot_sig[0] - prev_total[0]
                                    d_ca = tot_sig[1] - prev_total[1]
                                    d_cw = tot_sig[2] - prev_total[2]
                                    d_out = tot_sig[3] - prev_total[3]
                                    d_re = tot_sig[4] - prev_total[4]
                                    if d_in < 0 or d_out < 0:
                                        d_in = int(last.get("input_tokens") or 0)
                                        d_ca = int(last.get("cached_input_tokens") or 0)
                                        d_cw = int(last.get("cache_write_input_tokens") or 0)
                                        d_out = int(last.get("output_tokens") or 0)
                                        d_re = int(last.get("reasoning_output_tokens") or 0)
                                prev_total = tot_sig
                                if d_in == 0 and d_ca == 0 and d_out == 0:
                                    continue
                                ts_ms = iso_to_ms(obj.get("timestamp"))
                                if not ts_ms:
                                    continue
                                day = day_of_ms(ts_ms, tz)
                                if day < cutoff_day:
                                    continue
                                ded_key = (session_id, tot_sig)
                                if ded_key in seen_keys:
                                    continue
                                seen_keys.add(ded_key)
                                records.append({
                                    "provider": "codex",
                                    "source": "codex-sessions",
                                    "session": session_id,
                                    "ts_ms": ts_ms,
                                    "day": day,
                                    "hour": hour_of_ms(ts_ms, tz),
                                    "model": model,
                                    "uncached": max(0, d_in - d_ca - d_cw),
                                    "cached": max(0, d_ca),
                                    "cache_write": max(0, d_cw),
                                    "output": max(0, d_out),
                                    "reasoning": max(0, d_re),
                                })
                except OSError as ex:
                    warnings.append(f"تعذرت قراءة {fn}: {ex}")

    return records, warnings


# ---- Aggregation ----

def aggregate_subset(
    subset: list[dict[str, Any]],
    rate_cache: dict[str, dict[str, Any] | None],
    rate_doc: dict[str, Any],
) -> dict[str, Any]:
    u = sum(r["uncached"] for r in subset)
    c = sum(r["cached"] for r in subset)
    cw = sum(r["cache_write"] for r in subset)
    o = sum(r["output"] for r in subset)
    re_ = sum(r["reasoning"] for r in subset)
    cost = 0.0
    savings = 0.0
    unpriced_calls = 0
    for r in subset:
        pc, ps = price_record(r, rate_cache, rate_doc)
        if pc is None:
            unpriced_calls += 1
        else:
            cost += pc
            savings += ps or 0.0
    tot_in = u + c + cw
    tot_all = tot_in + o
    fresh = u + cw + o
    return {
        "calls": len(subset),
        "sessions": len({(r["provider"], r["session"]) for r in subset}),
        "active_days": len({r["day"] for r in subset}),
        "active_hours": len({(r["day"], r["hour"]) for r in subset}),
        "uncached": u,
        "cached": c,
        "cache_write": cw,
        "output": o,
        "reasoning": re_,
        "total_in": tot_in,
        "total_all": tot_all,
        "fresh_io": fresh,
        "cache_hit_pct": round(c / tot_in * 100, 2) if tot_in else 0.0,
        "reas_pct": round(re_ / o * 100, 1) if o else 0.0,
        "cost_usd": round(cost, 4),
        "savings_usd": round(savings, 4),
        "unpriced_calls": unpriced_calls,
    }


def group_by_model(
    subset: list[dict[str, Any]],
    rate_cache: dict[str, dict[str, Any] | None],
    rate_doc: dict[str, Any],
) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for r in subset:
        groups.setdefault((r["provider"], r["model"]), []).append(r)
    out = []
    for (pv, md), rs in sorted(
        groups.items(),
        key=lambda x: -sum(r["uncached"] + r["cached"] + r["cache_write"] + r["output"] for r in x[1]),
    ):
        row = {"provider": pv, "model": md, **aggregate_subset(rs, rate_cache, rate_doc)}
        row["priced"] = resolve_rate(md, rate_doc) is not None
        out.append(row)
    return out


def group_by_source(
    subset: list[dict[str, Any]],
    rate_cache: dict[str, dict[str, Any] | None],
    rate_doc: dict[str, Any],
) -> list[dict[str, Any]]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for r in subset:
        groups.setdefault(r["source"], []).append(r)
    out = []
    for src, rs in sorted(
        groups.items(),
        key=lambda x: -sum(r["uncached"] + r["cached"] + r["cache_write"] + r["output"] for r in x[1]),
    ):
        out.append({"source": src, **aggregate_subset(rs, rate_cache, rate_doc)})
    return out


def group_sessions(
    subset: list[dict[str, Any]],
    rate_cache: dict[str, dict[str, Any] | None],
    rate_doc: dict[str, Any],
    titles: dict[str, str],
    limit: int = 50,
) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for r in subset:
        groups.setdefault((r["provider"], r["source"], r["session"]), []).append(r)
    out = []
    for (pv, src, sid), rs in sorted(
        groups.items(),
        key=lambda x: -sum(r["uncached"] + r["cached"] + r["cache_write"] + r["output"] for r in x[1]),
    )[:limit]:
        days = sorted({r["day"] for r in rs})
        models = sorted({r["model"] for r in rs})
        out.append({
            "provider": pv,
            "source": src,
            "session": sid[:8],
            "session_full": sid,
            "title": titles.get(sid.lower(), ""),
            "days": days,
            "models": models,
            **aggregate_subset(rs, rate_cache, rate_doc),
        })
    return out


def collect_report(
    days: int = 30,
    provider: str = "all",
    tz_offset: float | None = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    days_window = max(1, min(365, int(days)))
    tz = get_local_tz(tz_offset)
    now = datetime.datetime.now(tz)
    today_date = now.date()
    today_s = today_date.isoformat()
    yest_s = (today_date - datetime.timedelta(days=1)).isoformat()

    # Always scan at least 7 days so Today / Yesterday / 7d summary stay accurate
    scan_days = max(7, days_window)
    cutoff_date = today_date - datetime.timedelta(days=scan_days - 1)
    cutoff_day = cutoff_date.isoformat()
    cutoff_mtime = datetime.datetime.combine(
        cutoff_date - datetime.timedelta(days=1), datetime.time.min, tzinfo=tz
    ).timestamp()

    enum_map = load_enum_map()
    rate_doc = load_rates()
    titles = load_session_titles()

    records: list[dict[str, Any]] = []
    warnings: list[str] = []
    if provider in ("all", "antigravity"):
        ag_r, ag_w = scan_antigravity(cutoff_day, cutoff_mtime, tz, enum_map)
        records.extend(ag_r)
        warnings.extend(ag_w)
    if provider in ("all", "codex"):
        cx_r, cx_w = scan_codex(cutoff_day, cutoff_mtime, tz)
        records.extend(cx_r)
        warnings.extend(cx_w)

    rate_cache: dict[str, dict[str, Any] | None] = {}
    week_days = [(today_date - datetime.timedelta(days=i)).isoformat() for i in range(6, -1, -1)]
    window_days = [(today_date - datetime.timedelta(days=i)).isoformat() for i in range(days_window - 1, -1, -1)]

    today_recs = [r for r in records if r["day"] == today_s]
    yest_recs = [r for r in records if r["day"] == yest_s]
    week_recs = [r for r in records if r["day"] in week_days]
    win_recs = [r for r in records if r["day"] in window_days]

    periods = {
        "today": aggregate_subset(today_recs, rate_cache, rate_doc),
        "yesterday": aggregate_subset(yest_recs, rate_cache, rate_doc),
        "week": aggregate_subset(week_recs, rate_cache, rate_doc),
        "window": aggregate_subset(win_recs, rate_cache, rate_doc),
    }

    daily = []
    for d in window_days:
        sub = [r for r in records if r["day"] == d]
        a = aggregate_subset(sub, rate_cache, rate_doc)
        ag_a = aggregate_subset([r for r in sub if r["provider"] == "antigravity"], rate_cache, rate_doc)
        cx_a = aggregate_subset([r for r in sub if r["provider"] == "codex"], rate_cache, rate_doc)
        daily.append({
            "day": d,
            "wd": datetime.date.fromisoformat(d).strftime("%a"),
            **a,
            "ag_total": ag_a["total_all"],
            "ag_fresh": ag_a["fresh_io"],
            "cx_total": cx_a["total_all"],
            "cx_fresh": cx_a["fresh_io"],
        })

    hourly: dict[str, list[dict[str, Any]]] = {}
    for d in (today_s, yest_s):
        hrs = []
        for h in range(24):
            a = aggregate_subset([r for r in records if r["day"] == d and r["hour"] == h], rate_cache, rate_doc)
            hrs.append({
                "hour": h,
                "calls": a["calls"],
                "total": a["total_all"],
                "fresh": a["fresh_io"],
                "output": a["output"],
                "cost": a["cost_usd"],
            })
        hourly[d] = hrs

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "tz_label": fmt_tz_label(tz),
        "provider_filter": provider,
        "today": today_s,
        "yesterday": yest_s,
        "week_start": week_days[0],
        "window_days": days_window,
        "window_start": window_days[0],
        "scan_ms": elapsed_ms,
        "warnings": warnings,
        "sources_status": list_sources_status(),
        "periods": periods,
        "daily": daily,
        "hourly": hourly,
        "models": {
            "today": group_by_model(today_recs, rate_cache, rate_doc),
            "yesterday": group_by_model(yest_recs, rate_cache, rate_doc),
            "week": group_by_model(week_recs, rate_cache, rate_doc),
            "window": group_by_model(win_recs, rate_cache, rate_doc),
        },
        "sources": {
            "today": group_by_source(today_recs, rate_cache, rate_doc),
            "yesterday": group_by_source(yest_recs, rate_cache, rate_doc),
            "week": group_by_source(week_recs, rate_cache, rate_doc),
            "window": group_by_source(win_recs, rate_cache, rate_doc),
        },
        "sessions": {
            "today": group_sessions(today_recs, rate_cache, rate_doc, titles, 50),
            "yesterday": group_sessions(yest_recs, rate_cache, rate_doc, titles, 50),
            "week": group_sessions(week_recs, rate_cache, rate_doc, titles, 50),
            "window": group_sessions(win_recs, rate_cache, rate_doc, titles, 50),
        },
    }


def export_csv_bytes(days: int = 30, provider: str = "all", tz_offset: float | None = None) -> bytes:
    stats = collect_report(days=days, provider=provider, tz_offset=tz_offset)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "date",
        "weekday",
        "calls",
        "sessions",
        "uncached_input",
        "cached_input",
        "cache_write",
        "output",
        "reasoning",
        "total_incl_cache",
        "fresh_io",
        "cache_hit_pct",
        "antigravity_total",
        "codex_total",
        "estimated_cost_usd",
        "cache_savings_usd",
    ])
    for d in stats["daily"]:
        writer.writerow([
            d["day"],
            d["wd"],
            d["calls"],
            d["sessions"],
            d["uncached"],
            d["cached"],
            d["cache_write"],
            d["output"],
            d["reasoning"],
            d["total_all"],
            d["fresh_io"],
            d["cache_hit_pct"],
            d["ag_total"],
            d["cx_total"],
            d["cost_usd"],
            d["savings_usd"],
        ])
    # UTF-8 BOM for clean Excel opening
    return ("\ufeff" + buf.getvalue()).encode("utf-8")
