"use strict";

/**
 * Pure Node.js device-wide AI models & runtimes inventory scanner.
 * Read-only, zero external dependencies, strictly skips credentials/auth/key files.
 */

const fs = require("node:fs");
const path = require("node:path");
const {
  HOME,
  T3_USERDATA,
  T3_AG_CACHE,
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
} = require("./scanner");

const T3_MANIFEST = path.join(T3_USERDATA, "model-manifest.json");
const CODEX_MODELS_CACHE = path.join(HOME, ".codex", "models_cache.json");
const MINIMAX_CONFIG = path.join(HOME, ".minimax", "config.yaml");
const QWEN_USAGE = path.join(HOME, ".qwen", "usage_record.jsonl");
const WEIGHT_EXTS = [".gguf", ".safetensors", ".onnx", ".pt", ".pth", ".bin"];

function fmtSize(numBytes) {
  if (numBytes >= 1024 ** 3) return `${(numBytes / 1024 ** 3).toFixed(2)} GB`;
  if (numBytes >= 1024 ** 2) return `${(numBytes / 1024 ** 2).toFixed(1)} MB`;
  if (numBytes >= 1024) return `${Math.round(numBytes / 1024)} KB`;
  return `${numBytes} B`;
}

function priceHint(model, rateDoc) {
  const r = resolveRate(model, rateDoc);
  if (!r) return "";
  return `$${(r.in * 1e6).toFixed(2)} / $${(r.out * 1e6).toFixed(2)} /M`;
}

const SHARD = /^(.+?)[._-](\d+)-of-(\d+)$/i;
const SKIP_DIRS = new Set([".git", ".venv", "node_modules", "__pycache__", "llama.cpp", "blobs", ".locks"]);
const MIN_WEIGHT = 10 * 1024 * 1024;

function modelRoots() {
  const roots = [["LM Studio", path.join(HOME, ".lmstudio")]];
  const hfHome = process.env.HF_HOME || path.join(HOME, ".cache", "huggingface");
  if (process.env.HF_HUB_CACHE) roots.push(["HuggingFace", process.env.HF_HUB_CACHE]);
  roots.push(["HuggingFace", path.join(hfHome, "hub")], ["HuggingFace", path.join(HOME, ".cache", "huggingface", "hub")]);
  for (const entry of (process.env.AI_USES_REPORT_MODEL_DIRS || "").split(path.delimiter)) {
    if (entry.trim()) roots.push(["Local Weights", entry.trim().replace(/^~(?=[/\\]|$)/, () => HOME)]);
  }
  if (process.platform === "win32") {
    for (const drive of "CDEFG") {
      for (const sub of ["ai", "models", "LMStudio", "GGUF"]) roots.push(["Local Weights", drive + ":\\" + sub]);
    }
  } else {
    for (const sub of ["ai", "models"]) roots.push(["Local Weights", path.join(HOME, sub)]);
  }
  return roots;
}

function smallJson(file, limit) {
  try {
    if (fs.statSync(file).size <= limit) return safeReadJson(file);
  } catch {}
  return null;
}

function weightGroups(dir, filenames, tool) {
  const groups = new Map();
  const indexed = new Map();
  for (const name of filenames) {
    if (!/\.(safetensors|bin)\.index\.json$/i.test(name)) continue;
    const weights = smallJson(path.join(dir, name), 8 * 1024 ** 2)?.weight_map;
    if (!weights || typeof weights !== "object" || Array.isArray(weights)) continue;
    const stem = path.parse(name.slice(0, -".index.json".length)).name;
    const parts = new Set(Object.values(weights).filter((part) => typeof part === "string"));
    for (const part of parts) indexed.set(part, { stem, total: parts.size });
  }
  for (const name of filenames) {
    const file = path.join(dir, name);
    const parsed = path.parse(name);
    const ext = parsed.ext.toLowerCase();
    if (!WEIGHT_EXTS.includes(ext) || (tool === "LM Studio" && ![".gguf", ".safetensors"].includes(ext))) continue;
    const shard = SHARD.exec(parsed.name);
    const { stem, total } = indexed.get(name) || { stem: shard ? shard[1] : parsed.name, total: shard ? Number(shard[3]) : 0 };
    try {
      // HF snapshots link files to their shared blob. Use the target's file identity.
      const st = fs.statSync(file, { bigint: true });
      const size = Number(st.size);
      if (!st.isFile() || (!total && size < MIN_WEIGHT)) continue;
      const id = st.ino ? String(st.dev) + ":" + st.ino : fs.realpathSync(file);
      const key = [stem, ext, total].join("\0");
      if (!groups.has(key)) groups.set(key, { stem, ext, total, parts: [] });
      groups.get(key).parts.push({ file, id, size, mtime: Number(st.mtimeMs) });
    } catch {}
  }
  return groups;
}

function scanLocalWeights(offsetMin, warnings) {
  const items = [];
  let diskBytesTotal = 0;
  const seenBlobs = new Set();
  const seenManifests = new Set();

  // 1) Ollama manifests (v2 and legacy); shared layers occupy disk only once.
  const ollamaRoot = process.env.OLLAMA_MODELS || path.join(HOME, ".ollama", "models");
  const blobsDir = path.join(ollamaRoot, "blobs");
  for (const manifestRoot of [path.join(ollamaRoot, "manifests-v2"), path.join(ollamaRoot, "manifests")]) {
    if (!fs.existsSync(manifestRoot)) continue;
    for (const filePath of walkFiles(manifestRoot, [""])) {
      try {
        const rel = path.relative(manifestRoot, filePath).split(path.sep);
        const modelId = rel.length >= 2 ? `${rel.slice(0, -1).join("/")}:${rel[rel.length - 1]}` : path.basename(filePath);
        if (seenManifests.has(modelId)) continue;
        const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const layers = Array.isArray(data.layers) ? data.layers : [];
        let declaredBytes = 0;
        let presentBytes = 0;
        let allPresent = layers.length > 0;
        const selectedBlobs = new Map();
        for (const ly of layers) {
          declaredBytes += Number(ly.size || 0);
          const digest = String(ly.digest || "");
          if (!/^sha256:[A-Za-z0-9_-]+$/.test(digest)) {
            allPresent = false;
            continue;
          }
          if (!selectedBlobs.has(digest)) {
            const blob = path.join(blobsDir, "sha256-" + digest.slice(7));
            if (fs.existsSync(blob)) {
              const bytes = fs.statSync(blob).size;
              selectedBlobs.set(digest, bytes);
              presentBytes += bytes;
            } else allPresent = false;
          }
        }
        const onDisk = allPresent && presentBytes > 0;
        if (onDisk) {
          for (const [digest, bytes] of selectedBlobs) {
            if (!seenBlobs.has(digest)) diskBytesTotal += bytes;
            seenBlobs.add(digest);
          }
        }
        seenManifests.add(modelId);
        const sizeBytes = onDisk ? presentBytes : declaredBytes;
        const mt = fs.statSync(filePath).mtimeMs;
        items.push({
          id: modelId,
          name: modelId.split("/").pop(),
          category: "local",
          tool: "Ollama",
          status: onDisk ? "on_disk" : "manifest_only",
          status_label: onDisk ? "على القرص" : "Manifest فقط",
          size_bytes: sizeBytes,
          size_label: sizeBytes ? fmtSize(sizeBytes) : "—",
          on_disk: onDisk,
          calls: 0,
          tokens: 0,
          last_seen: dayOfMs(mt, offsetMin),
          price_label: "محلي",
          path: filePath,
          note: onDisk
            ? `Ollama · ملفات الأوزان موجودة (${fmtSize(presentBytes)})`
            : `تعريف فقط (الأوزان غير موجودة محلياً؛ الحجم المرجعي ${fmtSize(declaredBytes)})`,
        });
      } catch {}
    }
  }

  // 2) Bounded discovery, including HF hub/models--org--repo/snapshots/<revision>.
  const seenDirs = new Set();
  const seenGroups = new Set();
  const seenFiles = new Set();
  function visit(tool, dir, depth) {
    if (seenDirs.has(dir)) return;
    seenDirs.add(dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const filenames = entries.filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name).sort();
    const groups = weightGroups(dir, filenames, tool);
    if (groups.size) {
      const cfg = smallJson(path.join(dir, "config.json"), 2 * 1024 ** 2) || {};
      const hfDir = dir.split(path.sep).reverse().find((p) => p.startsWith("models--"));
      const repo = hfDir ? hfDir.slice(8).replace(/--/g, "/") : "";
      for (const { stem, ext, total, parts } of groups.values()) {
        const size = parts.reduce((n, part) => n + part.size, 0);
        const identity = [...new Set(parts.map((p) => p.id))].sort().join("\0");
        if (size < MIN_WEIGHT || seenGroups.has(identity)) continue;
        if (total && parts.length !== total) {
          warnings.push("مجموعة أوزان غير مكتملة (" + parts.length + "/" + total + ") في " + tool + ".");
          continue;
        }
        seenGroups.add(identity);
        for (const part of parts) {
          if (!seenFiles.has(part.id)) diskBytesTotal += part.size;
          seenFiles.add(part.id);
        }
        let name = stem;
        if (groups.size === 1) {
          name = String(cfg.model_name || repo || (["model", "pytorch_model"].includes(stem) ? path.basename(dir) : stem));
        }
        const bundled = tool === "LM Studio" && dir.toLowerCase().includes("bundled-models");
        const embed = stem.toLowerCase().includes("embed");
        let note = parts.length + " ملف أوزان (" + ext + ")";
        if (Array.isArray(cfg.architectures) && cfg.architectures.length) note += " · " + cfg.architectures[0];
        if (cfg.dtype) note += " · " + cfg.dtype;
        if (fs.existsSync(path.join(dir, "llama.cpp"))) note += " · يوجد llama.cpp";
        items.push({
          id: name,
          name: name.split("/").pop(),
          category: "local",
          tool,
          status: bundled ? "bundled" : "on_disk",
          status_label: bundled ? "مدمج محلياً" : "على القرص",
          size_bytes: size,
          size_label: fmtSize(size),
          on_disk: true,
          calls: 0,
          tokens: 0,
          last_seen: dayOfMs(parts.reduce((n, p) => Math.max(n, p.mtime), 0), offsetMin),
          price_label: embed ? "محلي (Embedding)" : "محلي",
          path: parts.length > 1 ? dir : parts[0].file,
          note,
        });
      }
    }
    if (depth === 6) return;
    const subdirs = entries.filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name.toLowerCase()));
    for (const sub of subdirs.map((e) => e.name).sort()) visit(tool, path.join(dir, sub), depth + 1);
  }
  for (const [tool, candidate] of modelRoots()) {
    let root;
    try { root = fs.realpathSync(candidate); } catch { continue; }
    if (root !== path.dirname(root)) visit(tool, root, 0);
  }
  return [items, diskBytesTotal];
}

function scanUsedModels(offsetMin, tzOffset, rateDoc, warnings) {
  const agg = new Map();
  const globalEnums = loadEnumMap();

  // 1) Historical Antigravity cache
  const cache = safeReadJson(T3_AG_CACHE);
  if (fs.existsSync(T3_AG_CACHE) && !cache?.databases) warnings.push("تعذرت قراءة بيانات Antigravity التاريخية.");
  if (cache && cache.databases && typeof cache.databases === "object") {
    const strings = Array.isArray(cache.strings) ? cache.strings : [];
    for (const ent of Object.values(cache.databases)) {
      if (!ent || typeof ent !== "object") continue;
      const enumToName = { ...globalEnums };
      for (const pair of Array.isArray(ent.m) ? ent.m : []) {
        if (Array.isArray(pair) && pair.length === 2) {
          const [eid, sidx] = pair;
          if (Number.isInteger(eid) && Number.isInteger(sidx) && typeof strings[sidx] === "string" && strings[sidx]) {
            enumToName[eid] = strings[sidx];
          }
        }
      }
      for (const cRec of Array.isArray(ent.c) ? ent.c : []) {
        if (!Array.isArray(cRec) || cRec.length < 10) continue;
        const tsMs = Number(cRec[0] || 0);
        const eid = Number(cRec[9] || 0);
        if (!Number.isSafeInteger(eid) || eid === 0 || eid === 1050) continue;
        const mname = enumToName[eid] || `ag-enum-${eid}`;
        const toks = Number(cRec[3] || 0) + Number(cRec[4] || 0) + Number(cRec[5] || 0) + Number(cRec[6] || 0);
        if (!Number.isSafeInteger(toks) || !Number.isSafeInteger(tsMs) || tsMs > 253402214400000 || tsMs < 0) continue;
        const key = `Antigravity\0${mname}`;
        let b = agg.get(key);
        if (!b) {
          b = { calls: 0, tokens: 0, lastMs: 0, errors: 0, note: "سجل تاريخي (Antigravity)" };
          agg.set(key, b);
        }
        b.calls += 1;
        b.tokens += toks;
        if (tsMs > b.lastMs) b.lastMs = tsMs;
      }
    }
  }

  // 2) Model timestamps come from all events, independent of the sessions limit.
  try {
    const rep = collectReport({ days: 90, provider: "all", tzOffset });
    for (const warning of rep.warnings || []) warnings.push(warning);
    for (const m of rep.models.window || []) {
      if (m.model === "ag-enum-0" || m.model === "ag-enum-1050") continue;
      const tool = { antigravity: "Antigravity", codex: "Codex", claude: "Claude Code", deepseek: "DeepSeek Harness" }[m.provider] || m.provider;
      const key = tool + "\0" + m.model;
      const prev = agg.get(key);
      const previousDay = prev?.lastMs ? dayOfMs(prev.lastMs, offsetMin) : "";
      agg.set(key, {
        calls: Math.max(m.calls, prev?.calls || 0),
        tokens: Math.max(m.total_all, prev?.tokens || 0),
        lastSeen: m.last_seen > previousDay ? m.last_seen : previousDay,
        errors: 0,
        note: "آخر 90 يوم: " + m.calls + " استدعاء · كاش " + m.cache_hit_pct.toFixed(1) + "%",
      });
    }
  } catch {
    warnings.push("تعذرت قراءة سجل الاستخدام الحديث.");
  }

  // 3) Skip only the damaged line, keeping all subsequent valid Qwen events.
  let skipped = 0;
  try {
    if (fs.existsSync(QWEN_USAGE)) {
      for (const line of fs.readFileSync(QWEN_USAGE, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        let tsMs, counters;
        try {
          const obj = JSON.parse(line.trim());
          tsMs = Number(obj.timestamp || 0);
          if (!Number.isFinite(new Date(tsMs).getTime()) || !obj.models ||
              typeof obj.models !== "object" || Array.isArray(obj.models)) throw new Error("invalid event");
          counters = Object.entries(obj.models).map(([model, md]) => {
            if (!md || typeof md !== "object" || Array.isArray(md)) throw new Error("invalid model");
            const values = ["requests", "errors", "totalTokens"].map((key) => Number(md[key] || 0));
            if (values.some((v) => !Number.isSafeInteger(v) || v < 0)) throw new Error("invalid counter");
            return [model, ...values];
          });
        } catch {
          skipped++;
          continue;
        }
        for (const [model, requests, errors, tokens] of counters) {
          const key = "Qwen Code\0" + model;
          if (!agg.has(key)) agg.set(key, { calls: 0, tokens: 0, lastMs: 0, errors: 0 });
          const b = agg.get(key);
          b.calls += requests;
          b.errors += errors;
          b.tokens += tokens;
          b.lastMs = Math.max(b.lastMs, tsMs);
          b.note = b.errors ? b.calls + " محاولة (" + b.errors + " خطأ)" : b.calls + " طلب";
        }
      }
    }
  } catch {
    warnings.push("تعذرت قراءة سجل Qwen Code.");
  }
  if (skipped) warnings.push("تجاهلنا " + skipped + " من السطور التالفة في سجل Qwen Code.");

  const entries = [...agg.entries()].sort((a, b) => {
    if (b[1].tokens !== a[1].tokens) return b[1].tokens - a[1].tokens;
    if (b[1].calls !== a[1].calls) return b[1].calls - a[1].calls;
    return a[0].localeCompare(b[0]);
  });

  return entries.map(([key, b]) => {
    const [tool, modelId] = key.split("\0");
    const isErr = b.tokens === 0 && b.errors > 0;
    return {
      id: modelId,
      name: modelId,
      category: "used",
      tool,
      status: isErr ? "used_err" : "used",
      status_label: isErr ? "محاولة فاشلة" : "مُستخدَم",
      size_bytes: 0,
      size_label: "",
      on_disk: false,
      calls: b.calls,
      tokens: b.tokens,
      last_seen: b.lastSeen || (b.lastMs ? dayOfMs(b.lastMs, offsetMin) : ""),
      price_label: priceHint(modelId, rateDoc) || "غير مسعّر",
      path: "",
      note: b.note,
    };
  });
}

function scanCatalogModels(offsetMin, rateDoc) {
  const items = [];

  // 1) T3 Code model-manifest.json
  const mmRoot = safeReadJson(T3_MANIFEST);
  if (mmRoot && mmRoot.manifest && typeof mmRoot.manifest === "object") {
    const manifest = mmRoot.manifest;
    const updated = String(manifest.updatedAt || "").slice(0, 10);
    const provLabels = { codex: "T3 · Codex", claudeAgent: "T3 · Claude", antigravity: "T3 · Antigravity" };
    for (const [pk, pv] of Object.entries(manifest.providers || {})) {
      if (!pv || !Array.isArray(pv.models)) continue;
      for (const m of pv.models) {
        if (!m || typeof m !== "object") continue;
        const slug = String(m.slug || m.id || "");
        if (!slug) continue;
        const isCurrent = String(m.status || "available") === "current";
        items.push({
          id: slug,
          name: String(m.name || slug),
          category: "catalog",
          tool: provLabels[pk] || `T3 · ${pk}`,
          status: isCurrent ? "current" : "legacy",
          status_label: isCurrent ? "حالي" : "إصدار سابق",
          size_bytes: 0,
          size_label: "",
          on_disk: false,
          calls: 0,
          tokens: 0,
          last_seen: updated,
          price_label: priceHint(slug, rateDoc) || "—",
          path: T3_MANIFEST,
          note: `مدرج في كتالوج T3 Code (${pk})`,
        });
      }
    }
  }

  // 2) Codex models_cache.json
  const cmc = safeReadJson(CODEX_MODELS_CACHE);
  if (cmc && Array.isArray(cmc.models)) {
    const fetched = String(cmc.fetched_at || "").slice(0, 10);
    for (const m of cmc.models) {
      if (!m || typeof m !== "object" || !m.slug) continue;
      const slug = String(m.slug);
      const vis = String(m.visibility || "list");
      items.push({
        id: slug,
        name: String(m.display_name || slug),
        category: "catalog",
        tool: "Codex Catalog",
        status: vis === "list" ? "current" : "hidden",
        status_label: vis === "list" ? "ظاهر" : "مخفي/داخلي",
        size_bytes: 0,
        size_label: "",
        on_disk: false,
        calls: 0,
        tokens: 0,
        last_seen: fetched,
        price_label: priceHint(slug, rateDoc) || "—",
        path: CODEX_MODELS_CACHE,
        note: `Codex models_cache (visibility=${vis})`,
      });
    }
  }

  // 3) MiniMax config.yaml (model names only, zero secrets)
  try {
    if (fs.existsSync(MINIMAX_CONFIG)) {
      const text = fs.readFileSync(MINIMAX_CONFIG, "utf8");
      const mDef = /^defaultModel:\s*(\S+)/m.exec(text);
      const defaultM = mDef ? mDef[1].replace(/['"]/g, "") : "";
      const found = new Set();
      for (const m of text.matchAll(/^\s*-\s*(MiniMax-[A-Za-z0-9._\-]+)\s*$/gm)) found.add(m[1]);
      for (const m of text.matchAll(/^\s*(MiniMax-[A-Za-z0-9._\-]+):\s*$/gm)) found.add(m[1]);
      const mt = dayOfMs(fs.statSync(MINIMAX_CONFIG).mtimeMs, offsetMin);
      for (const mid of [...found].sort()) {
        const isDef = defaultM.endsWith(mid);
        items.push({
          id: mid,
          name: mid,
          category: "catalog",
          tool: "MiniMax",
          status: isDef ? "default" : "current",
          status_label: isDef ? "افتراضي" : "مُعدّ",
          size_bytes: 0,
          size_label: "",
          on_disk: false,
          calls: 0,
          tokens: 0,
          last_seen: mt,
          price_label: priceHint(mid, rateDoc) || "—",
          path: MINIMAX_CONFIG,
          note: isDef ? "النموذج الافتراضي في MiniMax" : "مدرج في إعدادات MiniMax",
        });
      }
    }
  } catch {}

  return items;
}

function scanInstalledTools(offsetMin) {
  const candidates = [
    ["Antigravity", path.join(HOME, ".gemini", "antigravity")],
    ["Antigravity IDE", path.join(HOME, ".gemini", "antigravity-ide")],
    ["T3 Code", T3_USERDATA],
    ["Codex", path.join(HOME, ".codex")],
    ["Ollama", path.join(HOME, ".ollama")],
    ["LM Studio", path.join(HOME, ".lmstudio")],
    ["Qwen Code", path.join(HOME, ".qwen")],
    ["MiniMax", path.join(HOME, ".minimax")],
    ["Copilot", path.join(HOME, ".copilot")],
    ["Devin", path.join(HOME, ".devin")],
    ["Claude", path.join(HOME, ".claude")],
    ["Kimi", path.join(HOME, ".kimi")],
    ["Manus", path.join(HOME, ".manus")],
    ["Windsurf", path.join(HOME, ".windsurf")],
    ["Codeium", path.join(HOME, ".codeium")],
    ["DSH", path.join(HOME, ".dsh")],
  ];
  const out = [];
  for (const [name, p] of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const st = fs.statSync(p);
      const count = fs.readdirSync(p).length;
      out.push({ name, path: p, items: count, updated: dayOfMs(st.mtimeMs, offsetMin) });
    } catch {}
  }
  return out;
}

function collectDeviceModels({ tzOffset = null } = {}) {
  const t0 = Date.now();
  const offsetMin = getTzOffsetMinutes(tzOffset);
  const rateDoc = loadRates();

  const warnings = [];
  const [localItems, diskBytesTotal] = scanLocalWeights(offsetMin, warnings);
  const usedItems = scanUsedModels(offsetMin, tzOffset, rateDoc, warnings);
  const catalogItems = scanCatalogModels(offsetMin, rateDoc);
  const tools = scanInstalledTools(offsetMin);

  const allItems = [...localItems, ...usedItems, ...catalogItems];
  const uniqueIds = new Set(allItems.map((it) => it.id.toLowerCase()));
  const availableTools = [...new Set(allItems.map((it) => it.tool))].sort();

  return {
    generated_at: formatNowStr(Date.now(), offsetMin),
    tz_label: fmtTzLabel(offsetMin),
    scan_ms: Date.now() - t0,
    warnings,
    summary: {
      total_entries: allItems.length,
      unique_models: uniqueIds.size,
      local_count: localItems.length,
      local_on_disk: localItems.filter((x) => x.on_disk).length,
      local_disk_bytes: diskBytesTotal,
      local_disk_label: fmtSize(diskBytesTotal),
      manifest_only_count: localItems.filter((x) => x.status === "manifest_only").length,
      used_count: usedItems.filter((x) => x.status === "used").length,
      failed_count: usedItems.filter((x) => x.status === "used_err").length,
      catalog_count: catalogItems.length,
      tools_count: tools.length,
    },
    available_tools: availableTools,
    installed_tools: tools,
    items: allItems,
  };
}

module.exports = { collectDeviceModels };
