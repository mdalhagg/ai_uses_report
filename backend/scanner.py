"""
Local LLM token usage scanner for Antigravity, T3 Code, and Codex.
Zero external dependencies — Python stdlib only (3.14+ includes zstd).
"""

from __future__ import annotations

import csv
import datetime
import glob
import io
import json
import math
from functools import lru_cache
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

SCHEMA = json.loads(Path(__file__).with_name("report-schema.json").read_text(encoding="utf-8"))
SEED_ENUM_MAP = {int(k): v for k, v in SCHEMA["models"].items()}
_COUNTERS = SCHEMA["codex_counters"]
PERIOD_DAYS = SCHEMA["period_days"]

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
                        if eid not in enum_map and isinstance(strings[sidx], str) and strings[sidx]:
                            enum_map[eid] = strings[sidx]
    except Exception:
        pass
    return enum_map


def load_rates(sources=None, warnings=None) -> dict[str, dict[str, Any]]:
    rates = {}
    for name, path in (
        ("t3", T3_RATES_FILE),
        ("bundled", Path(__file__).with_name("rates.json")),
        ("custom", HOME / ".ai-uses-report" / "rates.json"),
    ):
        if not path.exists() and name != "bundled":
            continue
        try:
            doc = json.loads(path.read_text(encoding="utf-8-sig"))["document"]
            if not isinstance(doc, dict):
                raise ValueError()
            rates.update(doc)
            if sources is not None and doc:
                sources.append(name)
        except (OSError, ValueError, TypeError, KeyError):
            if warnings is not None:
                warnings.append(f"تعذر تحميل أسعار {name}")
    return rates


def _rate(value):
    if isinstance(value, (str, int, float)) and not isinstance(value, bool):
        try:
            price = float(value)
            if math.isfinite(price) and 0 <= price <= 1e12:
                return price
        except (ValueError, OverflowError):
            pass
    return None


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
        if not isinstance(entry, dict) or _rate(entry.get("input_cost_per_token")) is None:
            continue
        threshold = 272000 if entry.get("long_context_threshold") == 272000 else 200000
        rate = {"key": key, "threshold": threshold, "change": entry.get("change")}
        for name, field in (("in", "input_cost_per_token"), ("cache", "cache_read_input_token_cost"),
                            ("cw", "cache_creation_input_token_cost"), ("out", "output_cost_per_token")):
            rate[name] = _rate(entry.get(field))
            rate[name + "_long"] = _rate(entry.get(f"{field}_above_{threshold // 1000}k_tokens"))
        if rate["out"] is not None:
            return rate
    return None


def price_record(rec, rate_cache, doc):
    model = rec["model"]
    if model not in rate_cache:
        rate_cache[model] = resolve_rate(model, doc)
    rate = rate_cache[model]
    if not rate:
        return None, None
    long = rec["uncached"] + rec["cached"] + rec["cache_write"] > rate["threshold"]
    prices = []
    for name, counter in (("in", "uncached"), ("cache", "cached"), ("cw", "cache_write"), ("out", "output")):
        tier = rate[name + "_long"]
        price = tier if long and tier is not None else rate[name]
        if price is None and rec[counter]:
            return None, None
        prices.append(price or 0)
    factor = 1
    change = rate["change"]
    if isinstance(change, dict) and rec["day"] >= str(change.get("from")):
        factor = _rate(change.get("multiplier")) or 1
    inp, cached, write, out = prices
    cost = rec["uncached"] * inp + rec["cached"] * cached + rec["cache_write"] * write + rec["output"] * out
    return cost * factor, rec["cached"] * max(0, inp - cached) * factor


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

@lru_cache(maxsize=256)
def _ag_events(path: Path, version):
    # SQLite may keep new rows in its WAL. Both fingerprints belong in the key.
    events = []
    con = sqlite3.connect(sqlite_ro_uri(path), uri=True, timeout=2.0)
    try:
        for (meta,) in con.execute("SELECT metadata FROM steps WHERE metadata IS NOT NULL"):
            if not isinstance(meta, bytes):
                continue
            md = pb_dict(meta)
            if 9 not in md or md[9][0][0] != 2:
                continue
            usage = pb_dict(md[9][0][1])
            if not any(k in usage for k in (2, 3, 4, 5)):
                continue
            ts = next((ts for f in (7, 8, 32, 6, 1) if (ts := pb_ts_ms(md, f))), None)
            if ts:
                ids = [(k, v) for k in (11, 12, 7) if (v := pb_str(usage, k))]
                values = tuple(pb_int(usage, k) for k in (1, 2, 5, 4, 3, 9))
                events.append((ts, ids, values))
        hint = None
        if any(values[0] not in SEED_ENUM_MAP for _, _, values in events):
            try:
                for (b,) in con.execute("SELECT data FROM gen_metadata LIMIT 3"):
                    if isinstance(b, bytes) and (match := MODEL_HINT_RE.search(b.lower())):
                        hint = match[0].decode("ascii")
                        break
            except sqlite3.Error:
                pass
        return events, hint
    finally:
        con.close()


def scan_antigravity(
    cutoff_day: str,
    cutoff_mtime: float,
    tz: datetime.timezone,
    enum_map: dict[int, str],
) -> tuple[list[dict[str, Any]], list[str]]:
    records, warnings, seen = [], [], set()
    for label, directory in discover_antigravity_dirs():
        try:
            paths = sorted(path for path in directory.iterdir() if path.suffix.lower() == ".db")
        except OSError as ex:
            warnings.append(f"تعذرت قراءة {label} ({ex})")
            continue
        for path in paths:
            try:
                db = path.stat()
                try:
                    wal = Path(str(path) + "-wal").stat()
                except FileNotFoundError:
                    wal = None
                if max(db.st_mtime, wal.st_mtime if wal and wal.st_size else 0) < cutoff_mtime:
                    continue
                events, hint = _ag_events(path, (_fingerprint(db), _fingerprint(wal) if wal else None))
            except (OSError, sqlite3.Error, ValueError, OverflowError) as ex:
                warnings.append(f"تعذرت قراءة {path.name} ({ex})")
                continue
            for ts, ids, values in events:
                day = day_of_ms(ts, tz)
                if day < cutoff_day or any(k in seen for k in ids):
                    continue
                seen.update(ids)
                enum, uncached, cached, cw, output, reasoning = values
                records.append({
                    "provider": "antigravity", "source": label, "session": path.stem,
                    "ts_ms": ts, "day": day, "hour": hour_of_ms(ts, tz),
                    "model": enum_map.get(enum) or hint or f"ag-enum-{enum}",
                    "uncached": uncached, "cached": cached, "cache_write": cw,
                    "output": output, "reasoning": reasoning,
                })
    return records, warnings


def _signature(usage):
    if not isinstance(usage, dict) or not any(k in usage for k in _COUNTERS):
        return None
    values = tuple(usage.get(key, 0) for key in _COUNTERS)
    if not all(type(x) is int and 0 <= x <= 2**53 - 1 for x in values):
        raise ValueError("invalid counter")
    return values


@lru_cache(maxsize=256)
def _codex_events(path: Path, version, compressed: bool):
    # Cache only extracted counters, never conversation bodies. File identity,
    # size and mtime are part of the key. Dedupe and day filters run afterwards.
    events = []
    bad = 0
    session, model, prev = path.name, "unknown", None
    opener = _zstd.open if compressed else open
    with opener(path, "rt", encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
                if not isinstance(obj, dict):
                    raise ValueError()
                pl = obj.get("payload")
                if not isinstance(pl, dict):
                    continue
                if obj.get("type") == "session_meta" and isinstance(pl.get("id"), str) and pl["id"]:
                    if session != pl["id"]:
                        session, model, prev = pl["id"], "unknown", None
                elif obj.get("type") == "turn_context" and isinstance(pl.get("model"), str) and pl["model"]:
                    model = pl["model"]
                elif obj.get("type") == "event_msg" and pl.get("type") == "token_count":
                    info = pl.get("info")
                    if info is None:  # rate-limit notification only
                        continue
                    if not isinstance(info, dict):
                        raise ValueError()
                    total = _signature(info.get("total_token_usage"))
                    last = _signature(info.get("last_token_usage"))
                    ts = iso_to_ms(obj.get("timestamp"))
                    if not ts or ts < 0 or ts > 253402214400000 or not total or not last:
                        raise ValueError()
                    if total == prev:
                        continue
                    # A new file can start at a fork of any previous request.
                    # Its first cumulative balance includes inherited tokens.
                    # Charging only last_token_usage is independent of file order.
                    delta = tuple(a - b for a, b in zip(total, prev)) if prev else last
                    if any(x < 0 for x in delta):
                        delta = last
                    prev = total
                    if any(delta[:4]):
                        events.append((session, model, ts, total, delta))
            except (ValueError, TypeError, OverflowError, RecursionError):
                bad += 1
    return events, bad


def _fingerprint(st):
    return (st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def scan_codex(
    cutoff_day: str,
    cutoff_mtime: float,
    tz: datetime.timezone,
) -> tuple[list[dict[str, Any]], list[str]]:
    records, warnings, seen = [], [], set()
    for label, directory in (("codex-sessions", "sessions"), ("codex-archived", "archived_sessions")):
        base = HOME / ".codex" / directory
        if not base.exists():
            continue
        for root, dirs, files in os.walk(base, onerror=lambda ex: warnings.append(str(ex))):
            dirs.sort()
            for fn in sorted(files):
                if not fn.endswith((".jsonl", ".jsonl.zst")):
                    continue
                path = Path(root) / fn
                try:
                    stat = path.stat()
                    if stat.st_mtime < cutoff_mtime:
                        continue
                    compressed = fn.endswith(".zst")
                    if compressed and _zstd is None:
                        warnings.append(f"تعذّرت قراءة {fn} لغياب دعم zstd")
                        continue
                    events, bad = _codex_events(path, _fingerprint(stat), compressed)
                except Exception as ex:
                    # Includes EOFError and compression.zstd.ZstdError on damaged archives.
                    warnings.append(f"تعذّرت قراءة {fn} ({type(ex).__name__})")
                    continue
                if bad:
                    warnings.append(f"{fn} — عدد السطور التالفة التي تم تخطيها {bad}")
                for session, model, ts, total, delta in events:
                    day = day_of_ms(ts, tz)
                    key = (session, ts, total)
                    if day < cutoff_day or key in seen:
                        continue
                    seen.add(key)
                    inp, cached, cw, output, reasoning = delta
                    records.append({
                        "provider": "codex", "source": label, "session": session,
                        "ts_ms": ts, "day": day, "hour": hour_of_ms(ts, tz), "model": model,
                        "uncached": max(0, inp - cached - cw), "cached": cached,
                        "cache_write": cw, "output": output, "reasoning": reasoning,
                    })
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
        "cost_usd": None if subset and unpriced_calls == len(subset) else round(cost, 4),
        "savings_usd": None if subset and unpriced_calls == len(subset) else round(savings, 4),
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
        row["last_seen"] = max(r["day"] for r in rs)
        row["priced"] = row["unpriced_calls"] < row["calls"]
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
    limit: int | None = None,
) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for r in subset:
        groups.setdefault((r["provider"], r["session"]), []).append(r)
    out = []
    for (pv, sid), rs in sorted(
        groups.items(),
        key=lambda x: -sum(r["uncached"] + r["cached"] + r["cache_write"] + r["output"] for r in x[1]),
    )[:limit]:
        days = sorted({r["day"] for r in rs})
        models = sorted({r["model"] for r in rs})
        out.append({
            "provider": pv,
            "source": rs[0]["source"],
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
    warnings: list[str] = []
    rate_sources = []
    rate_doc = load_rates(rate_sources, warnings)
    titles = load_session_titles()

    records: list[dict[str, Any]] = []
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
                "unpriced_calls": a["unpriced_calls"],
            })
        hourly[d] = hrs

    result = {
        "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "tz_label": fmt_tz_label(tz),
        "provider_filter": provider,
        "today": today_s,
        "yesterday": yest_s,
        "week_start": week_days[0],
        "window_days": days_window,
        "window_start": window_days[0],
        "warnings": warnings,
        "rate_sources": rate_sources,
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
            "today": group_sessions(today_recs, rate_cache, rate_doc, titles),
            "yesterday": group_sessions(yest_recs, rate_cache, rate_doc, titles),
            "week": group_sessions(week_recs, rate_cache, rate_doc, titles),
            "window": group_sessions(win_recs, rate_cache, rate_doc, titles),
        },
    }
    result["scan_ms"] = int((time.perf_counter() - t0) * 1000)
    return result


def export_csv_bytes(days: int = 30, provider: str = "all", tz_offset: float | None = None,
                     period: str | None = None) -> bytes:
    days = PERIOD_DAYS.get(period, days)
    stats = collect_report(days=days, provider=provider, tz_offset=tz_offset)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(SCHEMA["csv_header"])
    for d in stats["daily"]:
        if period == "yesterday" and d["day"] != stats["yesterday"]:
            continue
        status = "unavailable" if d["cost_usd"] is None else ("partial" if d["unpriced_calls"] else "complete")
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
            d["unpriced_calls"], status, len(stats["warnings"]),
        ])
    # UTF-8 BOM for clean Excel opening
    return ("\ufeff" + buf.getvalue()).encode("utf-8")
