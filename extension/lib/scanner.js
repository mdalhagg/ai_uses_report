"use strict";

/**
 * Pure Node.js local LLM token usage scanner for Antigravity, T3 Code, Codex, Claude Code, and DeepSeek Harness.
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

// The VSIX bundles backend/ beside lib/, the checkout shares it with server.py.
const bundledBackend = path.join(__dirname, "..", "backend");
const backend = fs.existsSync(bundledBackend) ? bundledBackend : path.join(__dirname, "..", "..", "backend");
const schema = require(path.join(backend, "report-schema.json"));
const { models: SEED_ENUM_MAP, codex_counters: counters, period_days: periods } = schema;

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
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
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
          if (!(eid in enumMap) && typeof strings[sidx] === "string" && strings[sidx]) {
            enumMap[eid] = strings[sidx];
          }
        }
      }
    }
  }
  return enumMap;
}

function loadRates(sources = [], warnings = []) {
  const rates = Object.create(null);
  const bundled = path.join(backend, "rates.json");
  for (const [name, file] of [
    ["t3", T3_RATES_FILE], ["bundled", bundled], ["custom", path.join(HOME, ".ai-uses-report", "rates.json")],
  ]) {
    if (!fs.existsSync(file) && name !== "bundled") continue;
    const doc = safeReadJson(file)?.document;
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      warnings.push(`تعذر تحميل أسعار ${name}`);
      continue;
    }
    Object.assign(rates, doc);
    if (Object.keys(doc).length) sources.push(name);
  }
  return rates;
}

function unitPrice(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1e12 ? n : null;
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
    if (!entry || unitPrice(entry.input_cost_per_token) === null) continue;
    const threshold = entry.long_context_threshold === 272000 ? 272000 : 200000;
    const rate = { key, threshold, change: entry.change };
    for (const [name, field] of [
      ["in", "input_cost_per_token"], ["cache", "cache_read_input_token_cost"],
      ["cw", "cache_creation_input_token_cost"], ["out", "output_cost_per_token"],
    ]) {
      rate[name] = unitPrice(entry[field]);
      rate[name + "_long"] = unitPrice(entry[`${field}_above_${threshold / 1000}k_tokens`]);
    }
    if (rate.out !== null) return rate;
  }
  return null;
}

function priceRecord(rec, rateCache, doc) {
  const model = rec.model;
  if (!rateCache.has(model)) rateCache.set(model, resolveRate(model, doc));
  const rate = rateCache.get(model);
  if (!rate) return [null, null];
  const long = rec.uncached + rec.cached + rec.cache_write > rate.threshold;
  const prices = [];
  for (const [name, counter] of [["in", "uncached"], ["cache", "cached"], ["cw", "cache_write"], ["out", "output"]]) {
    const price = long ? rate[name + "_long"] ?? rate[name] : rate[name];
    if (price === null && rec[counter]) return [null, null];
    prices.push(price || 0);
  }
  const factor = rate.change && rec.day >= rate.change.from ? unitPrice(rate.change.multiplier) || 1 : 1;
  const [input, cached, write, out] = prices;
  const cost = rec.uncached * input + rec.cached * cached + rec.cache_write * write + rec.output * out;
  return [cost * factor, rec.cached * Math.max(0, input - cached) * factor];
}

function openSqliteReadOnly(filePath) {
  return new sqliteMod.DatabaseSync(filePath, { readOnly: true, timeout: 2000 });
}

function claudeProjectsDir() {
  const cfg = (process.env.CLAUDE_CONFIG_DIR || "").trim();
  const base = cfg ? cfg.replace(/^~(?=[/\\]|$)/, () => HOME) : path.join(HOME, ".claude");
  return path.join(base, "projects");
}

function dshSessionsDir() {
  const cfg = (process.env.DSH_HOME || "").trim();
  const base = cfg ? cfg.replace(/^~(?=[/\\]|$)/, () => HOME) : path.join(HOME, ".dsh");
  return path.join(base, "sessions");
}

function projectNameFromCwd(cwd) {
  if (typeof cwd !== "string") return "";
  const cleaned = cwd.trim().replace(/[/\\]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[/\\]+/).filter(Boolean);
  if (!parts.length) return "";
  const name = parts[parts.length - 1];
  return /^[A-Za-z]:$/.test(name) ? "" : name;
}

function loadSessionMeta() {
  const titles = new Map();
  const projects = new Map();
  if (!hasNativeSqlite() || !fs.existsSync(T3_STATE_DB)) return { titles, projects };
  let db = null;
  try {
    db = openSqliteReadOnly(T3_STATE_DB);
    const threadTitles = new Map();
    for (const r of db.prepare("SELECT thread_id, title FROM orchestration_v2_projection_threads WHERE title IS NOT NULL").all()) {
      threadTitles.set(String(r.thread_id), String(r.title));
    }
    const threadProjects = new Map();
    try {
      const projNames = new Map();
      for (const r of db.prepare("SELECT project_id, name FROM orchestration_v2_projection_projects WHERE name IS NOT NULL").all()) {
        projNames.set(String(r.project_id), String(r.name));
      }
      for (const r of db.prepare("SELECT thread_id, project_id FROM orchestration_v2_projection_threads WHERE project_id IS NOT NULL").all()) {
        const pname = projNames.get(String(r.project_id));
        if (pname) threadProjects.set(String(r.thread_id), pname);
      }
    } catch {
      // Optional columns/tables
    }
    for (const r of db.prepare("SELECT thread_id, payload_json FROM orchestration_v2_projection_provider_threads WHERE payload_json IS NOT NULL").all()) {
      const tkey = String(r.thread_id);
      const title = threadTitles.get(tkey);
      const proj = threadProjects.get(tkey) || "";
      if (!title && !proj) continue;
      let pl;
      try {
        pl = JSON.parse(String(r.payload_json));
      } catch {
        continue;
      }
      if (pl.nativeThreadRef && typeof pl.nativeThreadRef.nativeId === "string" && pl.nativeThreadRef.nativeId) {
        const nid = pl.nativeThreadRef.nativeId.toLowerCase();
        if (title) titles.set(nid, title);
        if (proj) projects.set(nid, proj);
      }
      for (const field of ["nativeThreadId", "providerThreadId", "externalThreadId", "id"]) {
        const val = pl[field];
        if (typeof val === "string" && val) {
          const m = UUID_RE.exec(val);
          if (m) {
            const nid = m[1].toLowerCase();
            if (title) titles.set(nid, title);
            if (proj) projects.set(nid, proj);
          }
        }
      }
    }
  } catch {
    // Best-effort only
  } finally {
    try { db?.close(); } catch {}
  }
  return { titles, projects };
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

function walkFiles(rootDir, exts, warnings) {
  const out = [];
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { warnings?.push(e.message); continue; }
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
    ["claude-projects", claudeProjectsDir()],
    ["dsh-sessions", dshSessionsDir()],
  ]) {
    let exists = false;
    let files = 0;
    try {
      exists = fs.existsSync(dir);
      if (exists) {
        const exts = label === "claude-projects"
          ? [".jsonl"]
          : label === "dsh-sessions"
            ? [".jsonl", ".jsonl.zst", ".jsonl.zstd"]
            : [".jsonl", ".jsonl.zst"];
        files = walkFiles(dir, exts).length;
      }
    } catch {}
    status.push({ label, path: dir, files, available: exists });
  }
  return status;
}

// ---- Scanners ----

// Cache parsed metadata across worker requests. Always reapply time windows,
// model maps and cross-file deduplication, even for unchanged files.
const fileCache = new Map();

function fingerprint(stat) {
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

function cachedFile(file, version, load) {
  const hit = fileCache.get(file);
  if (hit && hit.version === version) return hit.data;
  const data = load();
  fileCache.set(file, { version, data });
  if (fileCache.size > 512) fileCache.delete(fileCache.keys().next().value);
  return data;
}

function parseAntigravity(dbPath) {
  const db = openSqliteReadOnly(dbPath);
  try {
    const events = [];
    for (const row of db.prepare("SELECT metadata FROM steps WHERE metadata IS NOT NULL").iterate()) {
      const md = pbDict(row.metadata);
      const f9 = md.get(9);
      if (!f9?.length || f9[0][0] !== 2) continue;
      const u = pbDict(f9[0][1]);
      if (![2, 3, 4, 5].some((k) => u.has(k))) continue;
      const ts = pbTsMs(md, 7) || pbTsMs(md, 8) || pbTsMs(md, 32) || pbTsMs(md, 6) || pbTsMs(md, 1);
      if (!ts) continue;
      const ids = [];
      for (const k of [11, 12, 7]) {
        const id = pbStr(u, k);
        if (id) ids.push(k + ":" + id);
      }
      events.push({
        ts, ids, enumId: pbInt(u, 1), uncached: pbInt(u, 2), cached: pbInt(u, 5),
        cache_write: pbInt(u, 4), output: pbInt(u, 3), reasoning: pbInt(u, 9),
      });
    }
    let hint = null;
    if (events.some((r) => !SEED_ENUM_MAP[r.enumId])) {
      try {
        for (const g of db.prepare("SELECT data FROM gen_metadata LIMIT 3").all()) {
          const bytes = toUint8(g.data);
          if (!bytes) continue;
          const matches = Buffer.from(bytes).toString("latin1").match(MODEL_HINT_RE);
          if (matches) { hint = matches[0].toLowerCase(); break; }
        }
      } catch { /* Older databases may lack gen_metadata. */ }
    }
    return { events, hint };
  } finally {
    db.close();
  }
}

function scanAntigravity(cutoffDay, cutoffMtimeMs, offsetMin, enumMap, projects = new Map()) {
  const records = [], warnings = [], seen = new Set();
  if (!hasNativeSqlite()) return [records, ["بيئة التشغيل الحالية لا تدعم node:sqlite."]];
  for (const [label, dir] of discoverAntigravityDirs()) {
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
    } catch (err) {
      warnings.push(`تعذّرت قراءة ${label} (${err.message})`);
      continue;
    }
    for (const fn of files) {
      const dbPath = path.join(dir, fn);
      try {
        const stat = fs.statSync(dbPath);
        const wal = fs.statSync(dbPath + "-wal", { throwIfNoEntry: false });
        if (Math.max(stat.mtimeMs, wal?.size ? wal.mtimeMs : 0) < cutoffMtimeMs) continue;
        const version = fingerprint(stat) + "/" + (wal ? fingerprint(wal) : "");
        const { events, hint } = cachedFile(dbPath, version, () => parseAntigravity(dbPath));
        const sid = path.basename(fn, ".db");
        const project = projects.get(sid.toLowerCase()) || "";
        for (const { ts, ids, enumId, ...usage } of events) {
          const day = dayOfMs(ts, offsetMin);
          if (day < cutoffDay || ids.some((k) => seen.has(k))) continue;
          for (const k of ids) seen.add(k);
          records.push({
            provider: "antigravity", source: label, session: sid, project,
            ts_ms: ts, day, hour: hourOfMs(ts, offsetMin), ...usage,
            model: enumMap[enumId] || hint || `ag-enum-${enumId}`,
          });
        }
      } catch (err) {
        warnings.push(`تعذرت قراءة ${fn} (${err.message})`);
      }
    }
  }
  return [records, warnings];
}

// Some Node versions return partial output from a truncated zstd stream, and
// stop after the first frame of concatenated multi-frame zstd logs (such as DSH).
// Walk every frame boundary (RFC 8878 §3.1) and decompress each frame.
function decompressZstdAll(buf) {
  const chunks = [];
  let i = 0;
  do {
    const start = i;
    const magic = buf.readUInt32LE(i);
    i += 4;
    let skippable = false;
    if ((magic >>> 4) === 0x184d2a5) {
      skippable = true;
      i += 4 + buf.readUInt32LE(i); // skippable frame
    } else {
      if (magic !== 0xfd2fb528) throw new Error("invalid zstd frame");
      const flags = buf.readUInt8(i++);
      const single = Boolean(flags & 32);
      i += (single ? 0 : 1) + [0, 1, 2, 4][flags & 3] + [single ? 1 : 0, 2, 4, 8][flags >>> 6];
      let block;
      do {
        block = buf.readUIntLE(i, 3);
        i += 3 + (((block >>> 1) & 3) === 1 ? 1 : block >>> 3);
      } while (!(block & 1));
      if (flags & 4) i += 4;
    }
    if (i > buf.length) throw new Error("truncated zstd frame");
    if (!skippable) {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(start, i)));
    }
  } while (i < buf.length);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

function signature(usage) {
  if (!usage || typeof usage !== "object" || !counters.some((k) => Object.hasOwn(usage, k))) return null;
  const values = counters.map((k) => Object.hasOwn(usage, k) ? usage[k] : 0);
  return values.every((n) => Number.isSafeInteger(n) && n >= 0) ? values : null;
}

function parseCodexFile(filePath) {
  let buf = fs.readFileSync(filePath);
  if (filePath.endsWith(".zst")) {
    buf = decompressZstdAll(buf);
  }
  const events = [];
  let bad = 0, model = "unknown", session = path.basename(filePath), project = "", prev = null;
  // Decode a line at a time so the cache never retains conversation contents.
  for (let start = 0; start < buf.length;) {
    const newline = buf.indexOf(10, start);
    const end = newline < 0 ? buf.length : newline;
    const line = buf.toString("utf8", start, end).trim();
    start = end + 1;
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { bad++; continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) { bad++; continue; }
    const pl = obj.payload;
    if (!pl || typeof pl !== "object") continue;
    if (obj.type === "session_meta") {
      if (typeof pl.id === "string" && pl.id && pl.id !== session) {
        session = pl.id;
        model = "unknown";
        project = "";
        prev = null;
      }
      const pCwd = projectNameFromCwd(pl.cwd);
      if (pCwd) project = pCwd;
    } else if (obj.type === "turn_context" && typeof pl.model === "string" && pl.model) {
      model = pl.model;
    } else if (obj.type === "event_msg" && pl.type === "token_count" && pl.info != null) {
      const total = signature(pl.info.total_token_usage);
      const last = signature(pl.info.last_token_usage);
      const ts = isoToMs(obj.timestamp);
      if (!total || !last || !ts || ts < 0 || ts > 253402214400000) { bad++; continue; }
      if (prev && total.every((n, j) => n === prev[j])) continue;
      // Forked files inherit an earlier balance. Charge only the first
      // request's last_token_usage, independently of the file traversal order.
      let delta = prev ? total.map((n, j) => n - prev[j]) : last;
      if (delta.some((x) => x < 0)) delta = last;
      prev = total;
      if (delta.slice(0, 4).some(Boolean)) events.push({ session, model, project, ts, total, delta });
    }
  }
  return { events, bad };
}

function scanCodex(cutoffDay, cutoffMtimeMs, offsetMin) {
  const records = [], warnings = [], seen = new Set();
  for (const [source, directory] of [["codex-sessions", "sessions"], ["codex-archived", "archived_sessions"]]) {
    const base = path.join(HOME, ".codex", directory);
    if (!fs.existsSync(base)) continue;
    for (const filePath of walkFiles(base, [".jsonl", ".jsonl.zst"], warnings)) {
      const file = path.basename(filePath);
      try {
        const stat = fs.statSync(filePath);
        if (stat.mtimeMs < cutoffMtimeMs) continue;
        if (file.endsWith(".zst") && typeof zlib.zstdDecompressSync !== "function") {
          warnings.push(`تعذّرت قراءة ${file} لغياب دعم zstd`);
          continue;
        }
        const { events, bad } = cachedFile(filePath, fingerprint(stat), () => parseCodexFile(filePath));
        if (bad) warnings.push(`${file} — عدد السطور التالفة التي تم تخطيها ${bad}`);
        for (const { session, model, project, ts, total, delta } of events) {
          const day = dayOfMs(ts, offsetMin);
          const key = session + "|" + ts + "|" + total.join(",");
          if (day < cutoffDay || seen.has(key)) continue;
          seen.add(key);
          const [input, cached, cw, output, reasoning] = delta;
          records.push({
            provider: "codex", source, session, project, ts_ms: ts, day, hour: hourOfMs(ts, offsetMin), model,
            uncached: Math.max(0, input - cached - cw), cached, cache_write: cw, output, reasoning,
          });
        }
      } catch (err) {
        warnings.push(`تعذرت قراءة ${file} (${err.message})`);
      }
    }
  }
  return [records, warnings];
}

function parseClaudeFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const events = [];
  let bad = 0;
  const defaultSession = path.basename(filePath, ".jsonl");
  for (let start = 0; start < buf.length;) {
    const newline = buf.indexOf(10, start);
    const end = newline < 0 ? buf.length : newline;
    const line = buf.toString("utf8", start, end).trim();
    start = end + 1;
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { bad++; continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) { bad++; continue; }
    if (obj.type !== "assistant") continue;
    const msg = obj.message;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) continue;
    const usage = msg.usage;
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) continue;
    const vals = [];
    let valid = true;
    for (const field of ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens", "thinking_tokens"]) {
      const raw = usage[field] == null ? 0 : usage[field];
      if (!Number.isSafeInteger(raw) || raw < 0) { valid = false; break; }
      vals.push(raw);
    }
    if (!valid) { bad++; continue; }
    const [inp, cached, cw, output, reasoning] = vals;
    if (inp + cached + cw + output === 0) continue;
    const model = msg.model;
    if (typeof model !== "string" || !model || model === "<synthetic>") continue;
    const ts = isoToMs(obj.timestamp);
    if (!ts || ts < 0 || ts > 253402214400000) { bad++; continue; }
    const session = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : defaultSession;
    const project = projectNameFromCwd(obj.cwd);
    const reqId = typeof obj.requestId === "string" ? obj.requestId : "";
    const msgId = typeof msg.id === "string" ? msg.id : "";
    const dedupe = (msgId || reqId)
      ? `id\0${msgId}\0${reqId}`
      : `sig\0${session}\0${ts}\0${inp}\0${cached}\0${cw}\0${output}`;
    events.push({ dedupe, session, model, project, ts, uncached: inp, cached, cache_write: cw, output, reasoning });
  }
  return { events, bad };
}

function scanClaude(cutoffDay, cutoffMtimeMs, offsetMin) {
  const base = claudeProjectsDir();
  if (!fs.existsSync(base)) return [[], []];
  const warnings = [];
  // Keep largest snapshot per message/request ID to handle streaming updates.
  const best = new Map();
  for (const filePath of walkFiles(base, [".jsonl"], warnings)) {
    const file = path.basename(filePath);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoffMtimeMs) continue;
      const { events, bad } = cachedFile(filePath, fingerprint(stat), () => parseClaudeFile(filePath));
      if (bad) warnings.push(`${file} — عدد السطور التالفة التي تم تخطيها ${bad}`);
      for (const { dedupe, session, model, project, ts, uncached, cached, cache_write, output, reasoning } of events) {
        const day = dayOfMs(ts, offsetMin);
        if (day < cutoffDay) continue;
        const tot = uncached + cached + cache_write + output;
        const prev = best.get(dedupe);
        if (prev && (prev.tot > tot || (prev.tot === tot && prev.rec.ts_ms >= ts))) continue;
        best.set(dedupe, {
          tot,
          rec: {
            provider: "claude", source: "claude-projects", session, project,
            ts_ms: ts, day, hour: hourOfMs(ts, offsetMin), model,
            uncached, cached, cache_write, output, reasoning,
          },
        });
      }
    } catch (err) {
      warnings.push(`تعذرت قراءة ${file} (${err.message})`);
    }
  }
  return [[...best.values()].map((e) => e.rec), warnings];
}

function parseDshFile(filePath) {
  let buf = fs.readFileSync(filePath);
  if (filePath.endsWith(".zst") || filePath.endsWith(".zstd")) {
    buf = decompressZstdAll(buf);
  }
  const events = [];
  let bad = 0;
  const parent = path.basename(path.dirname(filePath));
  let session = parent.startsWith("session-") ? parent : path.basename(filePath);
  let model = "deepseek";
  let project = "";
  for (let start = 0; start < buf.length;) {
    const newline = buf.indexOf(10, start);
    const end = newline < 0 ? buf.length : newline;
    const line = buf.toString("utf8", start, end).trim();
    start = end + 1;
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { bad++; continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) { bad++; continue; }
    if (obj.type === "session") {
      if (typeof obj.id === "string" && obj.id) session = obj.id;
      const pCwd = projectNameFromCwd(obj.cwd);
      if (pCwd) project = pCwd;
    } else if (obj.type === "request/context") {
      const data = obj.data;
      if (data && typeof data === "object" && typeof data.model === "string" && data.model) {
        model = data.model;
      }
    } else if (obj.type === "assistant/message") {
      const data = obj.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      const usage = data.usage;
      if (!usage || typeof usage !== "object" || Array.isArray(usage)) continue;
      const vals = [];
      let valid = true;
      for (const field of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "thinkingTokens"]) {
        const raw = usage[field] == null ? 0 : usage[field];
        if (!Number.isSafeInteger(raw) || raw < 0) { valid = false; break; }
        vals.push(raw);
      }
      if (!valid) { bad++; continue; }
      const [inp, cached, cw, output, reasoning] = vals;
      if (inp + cached + cw + output === 0) continue;
      const ts = Number.isSafeInteger(obj.time) && obj.time >= 0 && obj.time <= 253402214400000
        ? obj.time
        : isoToMs(obj.timestamp);
      if (!ts || ts < 0 || ts > 253402214400000) { bad++; continue; }
      const seq = Number.isSafeInteger(obj.seq) ? obj.seq : "";
      const key = `${session}|${seq}|${ts}|${inp}|${cached}|${cw}|${output}`;
      events.push({ key, session, model, project, ts, uncached: inp, cached, cache_write: cw, output, reasoning });
    }
  }
  return { events, bad };
}

function scanDeepseek(cutoffDay, cutoffMtimeMs, offsetMin) {
  const base = dshSessionsDir();
  if (!fs.existsSync(base)) return [[], []];
  const records = [], warnings = [], seen = new Set();
  for (const filePath of walkFiles(base, [".jsonl", ".jsonl.zst", ".jsonl.zstd"], warnings)) {
    const file = path.basename(filePath);
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < cutoffMtimeMs) continue;
      if ((file.endsWith(".zst") || file.endsWith(".zstd")) && typeof zlib.zstdDecompressSync !== "function") {
        warnings.push(`تعذّرت قراءة ${file} لغياب دعم zstd`);
        continue;
      }
      const { events, bad } = cachedFile(filePath, fingerprint(stat), () => parseDshFile(filePath));
      if (bad) warnings.push(`${file} — عدد السطور التالفة التي تم تخطيها ${bad}`);
      for (const { key, session, model, project, ts, uncached, cached, cache_write, output, reasoning } of events) {
        const day = dayOfMs(ts, offsetMin);
        if (day < cutoffDay || seen.has(key)) continue;
        seen.add(key);
        records.push({
          provider: "deepseek", source: "dsh-sessions", session, project,
          ts_ms: ts, day, hour: hourOfMs(ts, offsetMin), model,
          uncached, cached, cache_write, output, reasoning,
        });
      }
    } catch (err) {
      warnings.push(`تعذرت قراءة ${file} (${err.message})`);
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
    cost_usd: subset.length && unpricedCalls === subset.length ? null : Math.round(cost * 10000) / 10000,
    savings_usd: subset.length && unpricedCalls === subset.length ? null : Math.round(savings * 10000) / 10000,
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
      last_seen: rs.reduce((day, r) => r.day > day ? r.day : day, ""),
    });
  }
  for (const row of out) row.priced = row.unpriced_calls < row.calls;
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

function groupByProject(subset, rateCache, rateDoc) {
  const groups = new Map();
  for (const r of subset) {
    const proj = r.project || "";
    let arr = groups.get(proj);
    if (!arr) { arr = []; groups.set(proj, arr); }
    arr.push(r);
  }
  const out = [];
  for (const [project, rs] of groups.entries()) {
    const providers = [...new Set(rs.map((x) => x.provider))].sort();
    out.push({ project, providers, ...aggregateSubset(rs, rateCache, rateDoc) });
  }
  out.sort((a, b) => b.total_all - a.total_all);
  return out;
}

function groupSessions(subset, rateCache, rateDoc, titles, limit) {
  const groups = new Map();
  for (const r of subset) {
    const k = `${r.provider}\0${r.session}`;
    let arr = groups.get(k);
    if (!arr) { arr = []; groups.set(k, arr); }
    arr.push(r);
  }
  const out = [];
  for (const rs of groups.values()) {
    const { provider, source, session: sid } = rs[0];
    const days = [...new Set(rs.map((x) => x.day))].sort();
    const models = [...new Set(rs.map((x) => x.model))].sort();
    const project = rs.find((x) => x.project)?.project || "";
    out.push({
      provider,
      source,
      session: sid.slice(0, 8),
      session_full: sid,
      project,
      title: titles.get(sid.toLowerCase()) || "",
      days,
      models,
      ...aggregateSubset(rs, rateCache, rateDoc),
    });
  }
  out.sort((a, b) => b.total_all - a.total_all);
  return out.slice(0, limit);
}

function collectReport({ days = 30, provider = "all", tzOffset = null, summaryOnly = false } = {}) {
  const t0 = Date.now();
  const daysWindow = Math.max(1, Math.min(365, Math.floor(Number(days || 30))));
  const safeProvider = ["all", "antigravity", "codex", "claude", "deepseek"].includes(provider) ? provider : "all";
  const offsetMin = getTzOffsetMinutes(tzOffset);
  const nowMs = Date.now();
  const todayStr = dayOfMs(nowMs, offsetMin);
  const yestStr = addDaysStr(todayStr, -1);

  // Always scan at least 14 days so 7d vs prior-7d delta is accurate
  const scanDays = Math.max(14, daysWindow);
  const cutoffDay = addDaysStr(todayStr, -(scanDays - 1));
  const cutoffMtimeMs = dayStartEpochMs(addDaysStr(cutoffDay, -1), offsetMin);

  const enumMap = loadEnumMap();
  const warnings = [], rateSources = [];
  const rateDoc = loadRates(rateSources, warnings);
  const { titles, projects: agProjects } = summaryOnly ? { titles: null, projects: new Map() } : loadSessionMeta();

  const records = [];
  if (safeProvider === "all" || safeProvider === "antigravity") {
    const [r, w] = scanAntigravity(cutoffDay, cutoffMtimeMs, offsetMin, enumMap, agProjects);
    for (const record of r) records.push(record);
    warnings.push(...w);
  }
  if (safeProvider === "all" || safeProvider === "codex") {
    const [r, w] = scanCodex(cutoffDay, cutoffMtimeMs, offsetMin);
    for (const record of r) records.push(record);
    warnings.push(...w);
  }
  if (safeProvider === "all" || safeProvider === "claude") {
    const [r, w] = scanClaude(cutoffDay, cutoffMtimeMs, offsetMin);
    for (const record of r) records.push(record);
    warnings.push(...w);
  }
  if (safeProvider === "all" || safeProvider === "deepseek") {
    const [r, w] = scanDeepseek(cutoffDay, cutoffMtimeMs, offsetMin);
    for (const record of r) records.push(record);
    warnings.push(...w);
  }

  const rateCache = new Map();
  const weekDays = [];
  for (let i = 6; i >= 0; i--) weekDays.push(addDaysStr(todayStr, -i));
  const weekSet = new Set(weekDays);

  const prevWeekDays = [];
  for (let i = 13; i >= 7; i--) prevWeekDays.push(addDaysStr(todayStr, -i));
  const prevWeekSet = new Set(prevWeekDays);

  const windowDays = [];
  for (let i = daysWindow - 1; i >= 0; i--) windowDays.push(addDaysStr(todayStr, -i));
  const windowSet = new Set(windowDays);

  const todayRecs = records.filter((r) => r.day === todayStr);
  const yestRecs = records.filter((r) => r.day === yestStr);
  const weekRecs = records.filter((r) => weekSet.has(r.day));
  const prevWeekRecs = records.filter((r) => prevWeekSet.has(r.day));
  const winRecs = records.filter((r) => windowSet.has(r.day));

  function burnBucket(hours) {
    const lo = nowMs - hours * 3600 * 1000;
    const sub = records.filter((r) => r.ts_ms >= lo && r.ts_ms <= nowMs);
    const a = aggregateSubset(sub, rateCache, rateDoc);
    a.hours = hours;
    a.rate_per_hour_total = Math.round((a.total_all / hours) * 10) / 10;
    a.rate_per_hour_fresh = Math.round((a.fresh_io / hours) * 10) / 10;
    return a;
  }

  const burn_rate = { last_5h: burnBucket(5), last_24h: burnBucket(24) };
  const previous_periods = { week: aggregateSubset(prevWeekRecs, rateCache, rateDoc) };
  const providers_week = {};
  for (const pv of ["antigravity", "codex", "claude", "deepseek"]) {
    const a = aggregateSubset(weekRecs.filter((r) => r.provider === pv), rateCache, rateDoc);
    providers_week[pv] = {
      total_all: a.total_all,
      fresh_io: a.fresh_io,
      calls: a.calls,
      cost_usd: a.cost_usd,
    };
  }

  const periods = {
    today: aggregateSubset(todayRecs, rateCache, rateDoc),
    yesterday: aggregateSubset(yestRecs, rateCache, rateDoc),
    week: aggregateSubset(weekRecs, rateCache, rateDoc),
  };
  if (summaryOnly) {
    const top = groupByModel(weekRecs, rateCache, rateDoc).slice(0, 5);
    const topProjects = groupByProject(weekRecs, rateCache, rateDoc).slice(0, 5);
    return {
      generated_at: formatNowStr(nowMs, offsetMin), tz_label: fmtTzLabel(offsetMin),
      today: todayStr, yesterday: yestStr, warnings,
      burn_rate, previous_periods, providers_week,
      periods, top_models_week: top, top_projects_week: topProjects,
      scan_ms: Date.now() - t0,
    };
  }
  periods.window = aggregateSubset(winRecs, rateCache, rateDoc);

  const daily = windowDays.map((d) => {
    const sub = records.filter((r) => r.day === d);
    const a = aggregateSubset(sub, rateCache, rateDoc);
    const agA = aggregateSubset(sub.filter((r) => r.provider === "antigravity"), rateCache, rateDoc);
    const cxA = aggregateSubset(sub.filter((r) => r.provider === "codex"), rateCache, rateDoc);
    const clA = aggregateSubset(sub.filter((r) => r.provider === "claude"), rateCache, rateDoc);
    const dsA = aggregateSubset(sub.filter((r) => r.provider === "deepseek"), rateCache, rateDoc);
    return {
      day: d,
      wd: weekdayOfDayStr(d),
      ...a,
      ag_total: agA.total_all,
      ag_fresh: agA.fresh_io,
      cx_total: cxA.total_all,
      cx_fresh: cxA.fresh_io,
      cl_total: clA.total_all,
      cl_fresh: clA.fresh_io,
      ds_total: dsA.total_all,
      ds_fresh: dsA.fresh_io,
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
        unpriced_calls: a.unpriced_calls,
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
    warnings,
    rate_sources: rateSources,
    sources_status: listSourcesStatus(),
    burn_rate,
    previous_periods,
    providers_week,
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
    projects: {
      today: groupByProject(todayRecs, rateCache, rateDoc),
      yesterday: groupByProject(yestRecs, rateCache, rateDoc),
      week: groupByProject(weekRecs, rateCache, rateDoc),
      window: groupByProject(winRecs, rateCache, rateDoc),
    },
    sessions: {
      today: groupSessions(todayRecs, rateCache, rateDoc, titles),
      yesterday: groupSessions(yestRecs, rateCache, rateDoc, titles),
      week: groupSessions(weekRecs, rateCache, rateDoc, titles),
      window: groupSessions(winRecs, rateCache, rateDoc, titles),
    },
    scan_ms: Date.now() - t0,
  };
}

function collectSummary({ tzOffset = null } = {}) {
  return collectReport({ days: 7, provider: "all", tzOffset, summaryOnly: true });
}

function exportCsvBuffer({ days = 30, provider = "all", tzOffset = null, period = "" } = {}) {
  if (Object.hasOwn(periods, period)) days = periods[period];
  const stats = collectReport({ days, provider, tzOffset });
  const header = schema.csv_header;
  const lines = [header.join(",")];
  for (const d of stats.daily) {
    if (period === "yesterday" && d.day !== stats.yesterday) continue;
    const status = d.cost_usd === null ? "unavailable" : (d.unpriced_calls ? "partial" : "complete");
    lines.push([
      d.day, d.wd, d.calls, d.sessions, d.uncached, d.cached,
      d.cache_write, d.output, d.reasoning, d.total_all, d.fresh_io,
      d.cache_hit_pct, d.ag_total, d.cx_total, d.cl_total, d.ds_total, d.cost_usd, d.savings_usd,
      d.unpriced_calls, status, stats.warnings.length,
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
