"use strict";

/**
 * Pure Node.js local LLM token usage scanner for Antigravity, T3 Code, and Codex.
 * Uses built-in `node:sqlite` (Node 22.5+) and `node:zlib.zstdDecompressSync` (Node 22.15+).
 * Zero external dependencies, zero Python required.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

let sqliteMod = null;
try {
  sqliteMod = require("node:sqlite");
} catch {
  sqliteMod = null;
}

const HOME = os.homedir();
const T3_USERDATA = path.join(HOME, ".t3", "userdata");
const T3_AG_CACHE = path.join(T3_USERDATA, "usage-antigravity-cache-v1.json");
const T3_RATES_FILE = path.join(T3_USERDATA, "usage-model-rates.json");
const T3_STATE_DB = path.join(T3_USERDATA, "statev2.sqlite");

const SEED_ENUM_MAP = {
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
};

const MODEL_HINT_RE = /(?:gemini|claude|gpt)-[a-z0-9.\-]+/gi;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const WD_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function hasNativeSqlite() {
  return Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function");
}

function getTzOffsetMinutes(tzOffsetHours) {
  if (tzOffsetHours !== null && tzOffsetHours !== undefined && tzOffsetHours !== "" && !Number.isNaN(Number(tzOffsetHours))) {
    return Math.round(Number(tzOffsetHours) * 60);
  }
  // JS getTimezoneOffset() is minutes behind UTC (e.g. -180 for UTC+03:00)
  return -new Date().getTimezoneOffset();
}

function fmtTzLabel(offsetMin) {
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `UTC${sign}${hh}:${mm}`;
}

function shiftedDate(ms, offsetMin) {
  return new Date(ms + offsetMin * 60_000);
}

function dayOfMs(ms, offsetMin) {
  const d = shiftedDate(ms, offsetMin);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function hourOfMs(ms, offsetMin) {
  return shiftedDate(ms, offsetMin).getUTCHours();
}

function weekdayOfDayStr(dayStr) {
  const [y, m, d] = dayStr.split("-").map(Number);
  return WD_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function addDaysStr(dayStr, delta) {
  const [y, m, d] = dayStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function dayStartEpochMs(dayStr, offsetMin) {
  const [y, m, d] = dayStr.split("-").map(Number);
  return Date.UTC(y, m - 1, d) - offsetMin * 60_000;
}

function formatNowStr(ms, offsetMin) {
  const d = shiftedDate(ms, offsetMin);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${y}-${mo}-${day} ${hh}:${mm}:${ss}`;
}

function isoToMs(s) {
  if (!s || typeof s !== "string") return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

// ---- Minimal Protobuf wire decoder (BigInt-safe for 64-bit varints) ----

function toUint8(val) {
  if (val instanceof Uint8Array) return val;
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  return null;
}

function parsePb(buf) {
  const n = buf.length;
  let i = 0;
  const out = [];
  while (i < n) {
    let key = 0n;
    let shift = 0n;
    while (i < n) {
      const b = buf[i++];
      key |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      if (shift > 63n) return null;
    }
    const field = Number(key >> 3n);
    const wt = Number(key & 7n);
    if (field === 0) return null;
    if (wt === 0) {
      let val = 0n;
      shift = 0n;
      while (i < n) {
        const b = buf[i++];
        val |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7n;
        if (shift > 70n) return null;
      }
      out.push([field, wt, val]);
    } else if (wt === 1) {
      if (i + 8 > n) return null;
      out.push([field, wt, buf.subarray(i, i + 8)]);
      i += 8;
    } else if (wt === 2) {
      let lnBig = 0n;
      shift = 0n;
      while (i < n) {
        const b = buf[i++];
        lnBig |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7n;
        if (shift > 35n) return null;
      }
      const ln = Number(lnBig);
      if (ln < 0 || i + ln > n) return null;
      out.push([field, wt, buf.subarray(i, i + ln)]);
      i += ln;
    } else if (wt === 5) {
      if (i + 4 > n) return null;
      out.push([field, wt, buf.subarray(i, i + 4)]);
      i += 4;
    } else {
      return null;
    }
  }
  return out;
}

function pbDict(buf) {
  const bytes = toUint8(buf);
  if (!bytes) return new Map();
  const parsed = parsePb(bytes);
  if (!parsed) return new Map();
  const map = new Map();
  for (const [f, wt, v] of parsed) {
    let list = map.get(f);
    if (!list) {
      list = [];
      map.set(f, list);
    }
    list.push([wt, v]);
  }
  return map;
}

function pbInt(map, field, fallback = 0) {
  const xs = map.get(field);
  if (!xs || !xs.length || xs[0][0] !== 0) return fallback;
  const v = xs[0][1];
  return typeof v === "bigint" ? Number(v) : Number(v || fallback);
}

const UTF8 = new TextDecoder("utf-8", { fatal: false });

function pbStr(map, field, fallback = "") {
  const xs = map.get(field);
  if (!xs || !xs.length || xs[0][0] !== 2) return fallback;
  try {
    return UTF8.decode(xs[0][1]);
  } catch {
    return fallback;
  }
}

function pbTsMs(map, field) {
  const xs = map.get(field);
  if (!xs || !xs.length || xs[0][0] !== 2) return null;
  const sub = pbDict(xs[0][1]);
  const sec = pbInt(sub, 1, 0);
  const nanos = pbInt(sub, 2, 0);
  if (sec < 1500000000 || sec > 2500000000) return null;
  return sec * 1000 + Math.floor(nanos / 1_000_000);
}

// ---- Runtime metadata & pricing loaders ----

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function loadEnumMap() {
  const enumMap = { ...SEED_ENUM_MAP };
  const cache = safeReadJson(T3_AG_CACHE);
  if (!cache) return enumMap;
  const strings = Array.isArray(cache.strings) ? cache.strings : [];
  const dbs = cache.databases && typeof cache.databases === "object" ? Object.values(cache.databases) : [];
  for (const ent of dbs) {
    if (!ent || !Array.isArray(ent.m)) continue;
    for (const pair of ent.m) {
      if (Array.isArray(pair) && pair.length === 2) {
        const [eid, sidx] = pair;
        if (Number.isInteger(eid) && Number.isInteger(sidx) && sidx >= 0 && sidx < strings.length) {
          if (!(eid in enumMap) && strings[sidx]) {
            enumMap[eid] = strings[sidx];
          }
        }
      }
    }
  }
  return enumMap;
}

function loadRates() {
  const json = safeReadJson(T3_RATES_FILE);
  return json && typeof json.document === "object" && json.document ? json.document : {};
}

function resolveRate(model, doc) {
  if (!doc || typeof doc !== "object") return null;
  const candidates = [model, `gemini/${model}`, `openai/${model}`, `anthropic/${model}`];
  const mBase = model.replace(/-tiered-(?:low|medium|high|xhigh)$/, "");
  if (mBase !== model) {
    candidates.push(mBase, `gemini/${mBase}`, `openai/${mBase}`);
  }
  for (const cand of [model, mBase]) {
    const stripped = cand.replace(/^(gemini)-\d+-/, "$1-");
    if (stripped !== cand) {
      candidates.push(`gemini/${stripped}`, stripped, `gemini/${cand}-eap`);
    }
  }
  for (const key of candidates) {
    const entry = doc[key];
    if (entry && typeof entry === "object" && entry.input_cost_per_token !== null && entry.input_cost_per_token !== undefined) {
      return {
        key,
        in: Number(entry.input_cost_per_token || 0),
        cache: Number(entry.cache_read_input_token_cost || 0),
        cw: Number(entry.cache_creation_input_token_cost || 0),
        out: Number(entry.output_cost_per_token || 0),
        in_200k: entry.input_cost_per_token_above_200k_tokens,
        cache_200k: entry.cache_read_input_token_cost_above_200k_tokens,
        out_200k: entry.output_cost_per_token_above_200k_tokens,
      };
    }
  }
  return null;
}

function priceRecord(rec, rateCache, doc) {
  const model = rec.model;
  if (!rateCache.has(model)) {
    rateCache.set(model, resolveRate(model, doc));
  }
  const r = rateCache.get(model);
  if (!r) return [null, null];
  const promptTotal = rec.uncached + rec.cached + rec.cache_write;
  const inP = r.in_200k && promptTotal > 200_000 ? Number(r.in_200k) : r.in;
  const caP = r.cache_200k && promptTotal > 200_000 ? Number(r.cache_200k) : r.cache;
  const outP = r.out_200k && promptTotal > 200_000 ? Number(r.out_200k) : r.out;
  const cost = rec.uncached * inP + rec.cached * caP + rec.cache_write * r.cw + rec.output * outP;
  const savings = rec.cached * Math.max(0, inP - caP);
  return [cost, savings];
}

function openSqliteReadOnly(filePath) {
  return new sqliteMod.DatabaseSync(filePath, { readOnly: true, timeout: 2000 });
}

function loadSessionTitles() {
  const titles = new Map();
  if (!hasNativeSqlite() || !fs.existsSync(T3_STATE_DB)) return titles;
  let db = null;
  try {
    db = openSqliteReadOnly(T3_STATE_DB);
    const threadTitles = new Map();
    for (const r of db.prepare("SELECT thread_id, title FROM orchestration_v2_projection_threads WHERE title IS NOT NULL").all()) {
      threadTitles.set(String(r.thread_id), String(r.title));
    }
    for (const r of db.prepare("SELECT thread_id, payload_json FROM orchestration_v2_projection_provider_threads WHERE payload_json IS NOT NULL").all()) {
      const title = threadTitles.get(String(r.thread_id));
      if (!title) continue;
      let pl;
      try {
        pl = JSON.parse(String(r.payload_json));
      } catch {
        continue;
      }
      if (pl.nativeThreadRef && typeof pl.nativeThreadRef.nativeId === "string" && pl.nativeThreadRef.nativeId) {
        titles.set(pl.nativeThreadRef.nativeId.toLowerCase(), title);
      }
      for (const field of ["nativeThreadId", "providerThreadId", "externalThreadId", "id"]) {
        const val = pl[field];
        if (typeof val === "string" && val) {
          const m = UUID_RE.exec(val);
          if (m) titles.set(m[1].toLowerCase(), title);
        }
      }
    }
  } catch {
    // Best-effort only
  } finally {
    try { db?.close(); } catch {}
  }
  return titles;
}

// ---- Source discovery ----

function discoverAntigravityDirs() {
  const dirs = [
    ["antigravity-desktop", path.join(HOME, ".gemini", "antigravity", "conversations")],
    ["antigravity-ide", path.join(HOME, ".gemini", "antigravity-ide", "conversations")],
    ["antigravity-cli", path.join(HOME, ".gemini", "antigravity-cli", "conversations")],
    ["antigravity-acp", path.join(HOME, ".gemini", "antigravity-acp", "conversations")],
  ];
  const t3AgRoot = path.join(T3_USERDATA, "providers", "antigravity");
  try {
    if (fs.existsSync(t3AgRoot)) {
      for (const entry of fs.readdirSync(t3AgRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const conv = path.join(t3AgRoot, entry.name, "antigravity-acp", "conversations");
        dirs.push(["antigravity-t3", conv]);
      }
    }
  } catch {}
  return dirs.filter(([, p]) => {
    try { return fs.existsSync(p) && fs.statSync(p).isDirectory(); } catch { return false; }
  });
}

function walkFiles(rootDir, exts) {
  const out = [];
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && exts.some((e) => ent.name.endsWith(e))) {
        out.push(full);
      }
    }
  }
  out.sort();
  return out;
}

function listSourcesStatus() {
  const status = [];
  for (const [label, dir] of discoverAntigravityDirs()) {
    let files = 0;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".db")).length;
    } catch {}
    status.push({ label, path: dir, files, available: true });
  }
  for (const [label, dir] of [
    ["codex-sessions", path.join(HOME, ".codex", "sessions")],
    ["codex-archived", path.join(HOME, ".codex", "archived_sessions")],
  ]) {
    let exists = false;
    let files = 0;
    try {
      exists = fs.existsSync(dir);
      if (exists) files = walkFiles(dir, [".jsonl", ".jsonl.zst"]).length;
    } catch {}
    status.push({ label, path: dir, files, available: exists });
  }
  return status;
}

// ---- Scanners ----

function scanAntigravity(cutoffDay, cutoffMtimeMs, offsetMin, enumMap) {
  const records = [];
  const seenIds = new Set();
  const warnings = [];
  if (!hasNativeSqlite()) {
    warnings.push("بيئة التشغيل الحالية لا تدعم node:sqlite.");
    return [records, warnings];
  }

  for (const [label, dir] of discoverAntigravityDirs()) {
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
    } catch {
      continue;
    }
    for (const fn of files) {
      const dbPath = path.join(dir, fn);
      try {
        const dbStat = fs.statSync(dbPath);
        let walMtime = 0;
        const walPath = dbPath + "-wal";
        if (fs.existsSync(walPath)) {
          const ws = fs.statSync(walPath);
          if (ws.size > 0) walMtime = ws.mtimeMs;
        }
        if (Math.max(dbStat.mtimeMs, walMtime) < cutoffMtimeMs) continue;
      } catch {
        continue;
      }

      let db = null;
      try {
        db = openSqliteReadOnly(dbPath);
        let hints = null;
        const sessionId = path.basename(dbPath, ".db");
        const rows = db.prepare("SELECT metadata FROM steps WHERE metadata IS NOT NULL").all();
        for (const row of rows) {
          const md = pbDict(row.metadata);
          const f9 = md.get(9);
          if (!f9 || !f9.length || f9[0][0] !== 2) continue;
          const u = pbDict(f9[0][1]);
          if (!u.has(2) && !u.has(3) && !u.has(4) && !u.has(5)) continue;
          const tsMs =
            pbTsMs(md, 7) ||
            pbTsMs(md, 8) ||
            pbTsMs(md, 32) ||
            pbTsMs(md, 6) ||
            pbTsMs(md, 1);
          if (!tsMs) continue;
          const day = dayOfMs(tsMs, offsetMin);
          if (day < cutoffDay) continue;

          const rid11 = pbStr(u, 11);
          const rid12 = pbStr(u, 12);
          const rid7 = pbStr(u, 7);
          const dids = [];
          if (rid11) dids.push(`ag:11:${rid11}`);
          if (rid12) dids.push(`ag:12:${rid12}`);
          if (rid7) dids.push(`ag:7:${rid7}`);
          if (dids.length && dids.some((k) => seenIds.has(k))) continue;
          for (const k of dids) seenIds.add(k);

          const enumId = pbInt(u, 1, 0);
          let model = enumMap[enumId];
          if (!model) {
            if (hints === null) {
              hints = [];
              try {
                for (const g of db.prepare("SELECT data FROM gen_metadata LIMIT 3").all()) {
                  const bytes = toUint8(g.data);
                  if (!bytes) continue;
                  const txt = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
                  const matches = txt.match(MODEL_HINT_RE);
                  if (matches) hints.push(...matches.map((s) => s.toLowerCase()));
                }
              } catch {}
            }
            model = hints.length ? hints[0] : `ag-enum-${enumId}`;
          }

          records.push({
            provider: "antigravity",
            source: label,
            session: sessionId,
            ts_ms: tsMs,
            day,
            hour: hourOfMs(tsMs, offsetMin),
            model,
            uncached: pbInt(u, 2, 0),
            cached: pbInt(u, 5, 0),
            cache_write: pbInt(u, 4, 0),
            output: pbInt(u, 3, 0),
            reasoning: pbInt(u, 9, 0),
          });
        }
      } catch (err) {
        warnings.push(`تعذرت قراءة ${fn}: ${err.message}`);
      } finally {
        try { db?.close(); } catch {}
      }
    }
  }
  return [records, warnings];
}

function readCodexFileLines(filePath) {
  if (filePath.endsWith(".jsonl.zst")) {
    if (typeof zlib.zstdDecompressSync !== "function") return null;
    const raw = fs.readFileSync(filePath);
    return zlib.zstdDecompressSync(raw).toString("utf8");
  }
  return fs.readFileSync(filePath, "utf8");
}

function scanCodex(cutoffDay, cutoffMtimeMs, offsetMin) {
  const records = [];
  const seenKeys = new Set();
  const warnings = [];

  for (const base of [path.join(HOME, ".codex", "sessions"), path.join(HOME, ".codex", "archived_sessions")]) {
    if (!fs.existsSync(base)) continue;
    for (const filePath of walkFiles(base, [".jsonl", ".jsonl.zst"])) {
      try {
        if (fs.statSync(filePath).mtimeMs < cutoffMtimeMs) continue;
      } catch {
        continue;
      }

      let content;
      try {
        content = readCodexFileLines(filePath);
        if (content === null) continue;
      } catch (err) {
        warnings.push(`تعذرت قراءة ${path.basename(filePath)}: ${err.message}`);
        continue;
      }

      let model = "unknown";
      let sessionId = path.basename(filePath);
      let prevSig = null;

      for (const line of content.split(/\r?\n/)) {
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        const t = obj.type;
        const pl = obj.payload;
        if (!pl || typeof pl !== "object") continue;

        if (t === "session_meta") {
          if (pl.id) sessionId = String(pl.id);
        } else if (t === "turn_context" && pl.model) {
          model = String(pl.model);
        } else if (t === "event_msg" && pl.type === "token_count") {
          const info = pl.info;
          if (!info || typeof info !== "object") continue;
          const tot = info.total_token_usage;
          const last = info.last_token_usage;
          if (!tot || typeof tot !== "object" || !last || typeof last !== "object") continue;

          const sig = [
            Number(tot.input_tokens || 0),
            Number(tot.cached_input_tokens || 0),
            Number(tot.cache_write_input_tokens || 0),
            Number(tot.output_tokens || 0),
            Number(tot.reasoning_output_tokens || 0),
          ];
          const sigKey = sig.join(",");
          if (prevSig && prevSig.key === sigKey) continue;

          let dIn, dCa, dCw, dOut, dRe;
          if (!prevSig) {
            [dIn, dCa, dCw, dOut, dRe] = sig;
          } else {
            dIn = sig[0] - prevSig.arr[0];
            dCa = sig[1] - prevSig.arr[1];
            dCw = sig[2] - prevSig.arr[2];
            dOut = sig[3] - prevSig.arr[3];
            dRe = sig[4] - prevSig.arr[4];
            if (dIn < 0 || dOut < 0) {
              dIn = Number(last.input_tokens || 0);
              dCa = Number(last.cached_input_tokens || 0);
              dCw = Number(last.cache_write_input_tokens || 0);
              dOut = Number(last.output_tokens || 0);
              dRe = Number(last.reasoning_output_tokens || 0);
            }
          }
          prevSig = { arr: sig, key: sigKey };
          if (dIn === 0 && dCa === 0 && dOut === 0) continue;

          const tsMs = isoToMs(obj.timestamp);
          if (!tsMs) continue;
          const day = dayOfMs(tsMs, offsetMin);
          if (day < cutoffDay) continue;

          const dedKey = `${sessionId}|${sigKey}`;
          if (seenKeys.has(dedKey)) continue;
          seenKeys.add(dedKey);

          records.push({
            provider: "codex",
            source: "codex-sessions",
            session: sessionId,
            ts_ms: tsMs,
            day,
            hour: hourOfMs(tsMs, offsetMin),
            model,
            uncached: Math.max(0, dIn - dCa - dCw),
            cached: Math.max(0, dCa),
            cache_write: Math.max(0, dCw),
            output: Math.max(0, dOut),
            reasoning: Math.max(0, dRe),
          });
        }
      }
    }
  }
  return [records, warnings];
}

// ---- Aggregation ----

function aggregateSubset(subset, rateCache, rateDoc) {
  let u = 0, c = 0, cw = 0, o = 0, re = 0;
  let cost = 0, savings = 0, unpricedCalls = 0;
  const sessions = new Set();
  const activeHours = new Set();
  const activeDays = new Set();

  for (const r of subset) {
    u += r.uncached;
    c += r.cached;
    cw += r.cache_write;
    o += r.output;
    re += r.reasoning;
    sessions.add(`${r.provider}|${r.session}`);
    activeHours.add(`${r.day}|${r.hour}`);
    activeDays.add(r.day);

    const [pc, ps] = priceRecord(r, rateCache, rateDoc);
    if (pc === null) unpricedCalls += 1;
    else {
      cost += pc;
      savings += ps || 0;
    }
  }

  const totIn = u + c + cw;
  const totAll = totIn + o;
  const fresh = u + cw + o;
  return {
    calls: subset.length,
    sessions: sessions.size,
    active_days: activeDays.size,
    active_hours: activeHours.size,
    uncached: u,
    cached: c,
    cache_write: cw,
    output: o,
    reasoning: re,
    total_in: totIn,
    total_all: totAll,
    fresh_io: fresh,
    cache_hit_pct: totIn ? Math.round((c / totIn) * 10000) / 100 : 0,
    reas_pct: o ? Math.round((re / o) * 1000) / 10 : 0,
    cost_usd: Math.round(cost * 10000) / 10000,
    savings_usd: Math.round(savings * 10000) / 10000,
    unpriced_calls: unpricedCalls,
  };
}

function groupByModel(subset, rateCache, rateDoc) {
  const groups = new Map();
  for (const r of subset) {
    const k = `${r.provider}\0${r.model}`;
    let arr = groups.get(k);
    if (!arr) { arr = []; groups.set(k, arr); }
    arr.push(r);
  }
  const out = [];
  for (const [k, rs] of groups.entries()) {
    const [provider, model] = k.split("\0");
    out.push({
      provider,
      model,
      ...aggregateSubset(rs, rateCache, rateDoc),
      priced: resolveRate(model, rateDoc) !== null,
    });
  }
  out.sort((a, b) => b.total_all - a.total_all);
  return out;
}

function groupBySource(subset, rateCache, rateDoc) {
  const groups = new Map();
  for (const r of subset) {
    let arr = groups.get(r.source);
    if (!arr) { arr = []; groups.set(r.source, arr); }
    arr.push(r);
  }
  const out = [];
  for (const [source, rs] of groups.entries()) {
    out.push({ source, ...aggregateSubset(rs, rateCache, rateDoc) });
  }
  out.sort((a, b) => b.total_all - a.total_all);
  return out;
}

function groupSessions(subset, rateCache, rateDoc, titles, limit = 50) {
  const groups = new Map();
  for (const r of subset) {
    const k = `${r.provider}\0${r.source}\0${r.session}`;
    let arr = groups.get(k);
    if (!arr) { arr = []; groups.set(k, arr); }
    arr.push(r);
  }
  const out = [];
  for (const [k, rs] of groups.entries()) {
    const [provider, source, sid] = k.split("\0");
    const days = [...new Set(rs.map((x) => x.day))].sort();
    const models = [...new Set(rs.map((x) => x.model))].sort();
    out.push({
      provider,
      source,
      session: sid.slice(0, 8),
      session_full: sid,
      title: titles.get(sid.toLowerCase()) || "",
      days,
      models,
      ...aggregateSubset(rs, rateCache, rateDoc),
    });
  }
  out.sort((a, b) => b.total_all - a.total_all);
  return out.slice(0, limit);
}

function collectReport({ days = 30, provider = "all", tzOffset = null } = {}) {
  const t0 = Date.now();
  const daysWindow = Math.max(1, Math.min(365, Math.floor(Number(days || 30))));
  const safeProvider = ["all", "antigravity", "codex"].includes(provider) ? provider : "all";
  const offsetMin = getTzOffsetMinutes(tzOffset);
  const nowMs = Date.now();
  const todayStr = dayOfMs(nowMs, offsetMin);
  const yestStr = addDaysStr(todayStr, -1);

  const scanDays = Math.max(7, daysWindow);
  const cutoffDay = addDaysStr(todayStr, -(scanDays - 1));
  const cutoffMtimeMs = dayStartEpochMs(addDaysStr(cutoffDay, -1), offsetMin);

  const enumMap = loadEnumMap();
  const rateDoc = loadRates();
  const titles = loadSessionTitles();

  const records = [];
  const warnings = [];
  if (safeProvider === "all" || safeProvider === "antigravity") {
    const [r, w] = scanAntigravity(cutoffDay, cutoffMtimeMs, offsetMin, enumMap);
    records.push(...r);
    warnings.push(...w);
  }
  if (safeProvider === "all" || safeProvider === "codex") {
    const [r, w] = scanCodex(cutoffDay, cutoffMtimeMs, offsetMin);
    records.push(...r);
    warnings.push(...w);
  }

  const rateCache = new Map();
  const weekDays = [];
  for (let i = 6; i >= 0; i--) weekDays.push(addDaysStr(todayStr, -i));
  const weekSet = new Set(weekDays);

  const windowDays = [];
  for (let i = daysWindow - 1; i >= 0; i--) windowDays.push(addDaysStr(todayStr, -i));
  const windowSet = new Set(windowDays);

  const todayRecs = records.filter((r) => r.day === todayStr);
  const yestRecs = records.filter((r) => r.day === yestStr);
  const weekRecs = records.filter((r) => weekSet.has(r.day));
  const winRecs = records.filter((r) => windowSet.has(r.day));

  const periods = {
    today: aggregateSubset(todayRecs, rateCache, rateDoc),
    yesterday: aggregateSubset(yestRecs, rateCache, rateDoc),
    week: aggregateSubset(weekRecs, rateCache, rateDoc),
    window: aggregateSubset(winRecs, rateCache, rateDoc),
  };

  const daily = windowDays.map((d) => {
    const sub = records.filter((r) => r.day === d);
    const a = aggregateSubset(sub, rateCache, rateDoc);
    const agA = aggregateSubset(sub.filter((r) => r.provider === "antigravity"), rateCache, rateDoc);
    const cxA = aggregateSubset(sub.filter((r) => r.provider === "codex"), rateCache, rateDoc);
    return {
      day: d,
      wd: weekdayOfDayStr(d),
      ...a,
      ag_total: agA.total_all,
      ag_fresh: agA.fresh_io,
      cx_total: cxA.total_all,
      cx_fresh: cxA.fresh_io,
    };
  });

  const hourly = {};
  for (const d of [todayStr, yestStr]) {
    const hrs = [];
    for (let h = 0; h < 24; h++) {
      const a = aggregateSubset(records.filter((r) => r.day === d && r.hour === h), rateCache, rateDoc);
      hrs.push({
        hour: h,
        calls: a.calls,
        total: a.total_all,
        fresh: a.fresh_io,
        output: a.output,
        cost: a.cost_usd,
      });
    }
    hourly[d] = hrs;
  }

  return {
    generated_at: formatNowStr(nowMs, offsetMin),
    tz_label: fmtTzLabel(offsetMin),
    provider_filter: safeProvider,
    today: todayStr,
    yesterday: yestStr,
    week_start: weekDays[0],
    window_days: daysWindow,
    window_start: windowDays[0],
    scan_ms: Date.now() - t0,
    warnings,
    sources_status: listSourcesStatus(),
    periods,
    daily,
    hourly,
    models: {
      today: groupByModel(todayRecs, rateCache, rateDoc),
      yesterday: groupByModel(yestRecs, rateCache, rateDoc),
      week: groupByModel(weekRecs, rateCache, rateDoc),
      window: groupByModel(winRecs, rateCache, rateDoc),
    },
    sources: {
      today: groupBySource(todayRecs, rateCache, rateDoc),
      yesterday: groupBySource(yestRecs, rateCache, rateDoc),
      week: groupBySource(weekRecs, rateCache, rateDoc),
      window: groupBySource(winRecs, rateCache, rateDoc),
    },
    sessions: {
      today: groupSessions(todayRecs, rateCache, rateDoc, titles, 50),
      yesterday: groupSessions(yestRecs, rateCache, rateDoc, titles, 50),
      week: groupSessions(weekRecs, rateCache, rateDoc, titles, 50),
      window: groupSessions(winRecs, rateCache, rateDoc, titles, 50),
    },
  };
}

function collectSummary({ tzOffset = null } = {}) {
  const data = collectReport({ days: 7, provider: "all", tzOffset });
  return {
    generated_at: data.generated_at,
    tz_label: data.tz_label,
    today: data.today,
    yesterday: data.yesterday,
    scan_ms: data.scan_ms,
    periods: {
      today: data.periods.today,
      yesterday: data.periods.yesterday,
      week: data.periods.week,
    },
    top_models_week: (data.models.week || []).slice(0, 5),
  };
}

function exportCsvBuffer({ days = 30, provider = "all", tzOffset = null } = {}) {
  const stats = collectReport({ days, provider, tzOffset });
  const header = [
    "date", "weekday", "calls", "sessions", "uncached_input", "cached_input",
    "cache_write", "output", "reasoning", "total_incl_cache", "fresh_io",
    "cache_hit_pct", "antigravity_total", "codex_total", "estimated_cost_usd", "cache_savings_usd",
  ];
  const lines = [header.join(",")];
  for (const d of stats.daily) {
    lines.push([
      d.day, d.wd, d.calls, d.sessions, d.uncached, d.cached,
      d.cache_write, d.output, d.reasoning, d.total_all, d.fresh_io,
      d.cache_hit_pct, d.ag_total, d.cx_total, d.cost_usd, d.savings_usd,
    ].join(","));
  }
  return Buffer.from("\ufeff" + lines.join("\r\n") + "\r\n", "utf8");
}

module.exports = {
  HOME,
  T3_USERDATA,
  T3_AG_CACHE,
  hasNativeSqlite,
  getTzOffsetMinutes,
  fmtTzLabel,
  dayOfMs,
  formatNowStr,
  loadEnumMap,
  loadRates,
  resolveRate,
  safeReadJson,
  walkFiles,
  collectReport,
  collectSummary,
  exportCsvBuffer,
};
