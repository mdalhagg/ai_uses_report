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

function scanLocalWeights(offsetMin) {
  const items = [];
  let diskBytesTotal = 0;

  // 1) Ollama manifests
  const ollamaRoot = path.join(HOME, ".ollama", "models");
  const blobsDir = path.join(ollamaRoot, "blobs");
  for (const manifestRoot of [path.join(ollamaRoot, "manifests-v2"), path.join(ollamaRoot, "manifests")]) {
    if (!fs.existsSync(manifestRoot)) continue;
    for (const filePath of walkFiles(manifestRoot, [""])) {
      try {
        const rel = path.relative(manifestRoot, filePath).split(path.sep);
        const modelId = rel.length >= 2 ? `${rel.slice(0, -1).join("/")}:${rel[rel.length - 1]}` : path.basename(filePath);
        const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const layers = Array.isArray(data.layers) ? data.layers : [];
        let declaredBytes = 0;
        let presentBytes = 0;
        let allPresent = layers.length > 0;
        for (const ly of layers) {
          declaredBytes += Number(ly.size || 0);
          const digest = String(ly.digest || "");
          if (digest.startsWith("sha256:")) {
            const blob = path.join(blobsDir, "sha256-" + digest.slice(7));
            if (fs.existsSync(blob)) presentBytes += fs.statSync(blob).size;
            else allPresent = false;
          }
        }
        const onDisk = allPresent && presentBytes > 0;
        if (onDisk) diskBytesTotal += presentBytes;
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

  // 2) LM Studio GGUF / safetensors (> 10 MB)
  const lmsRoot = path.join(HOME, ".lmstudio");
  if (fs.existsSync(lmsRoot)) {
    const seen = new Set();
    for (const fp of walkFiles(lmsRoot, [".gguf", ".safetensors"])) {
      let st;
      try { st = fs.statSync(fp); } catch { continue; }
      if (st.size < 10 * 1024 * 1024 || seen.has(fp)) continue;
      seen.add(fp);
      diskBytesTotal += st.size;
      const lower = fp.toLowerCase();
      const isBundled = lower.includes("bundled-models");
      const isEmbed = path.basename(fp).toLowerCase().includes("embed");
      items.push({
        id: path.parse(fp).name,
        name: path.basename(path.dirname(fp)) || path.parse(fp).name,
        category: "local",
        tool: "LM Studio",
        status: isBundled ? "bundled" : "on_disk",
        status_label: isBundled ? "مدمج محلياً" : "على القرص",
        size_bytes: st.size,
        size_label: fmtSize(st.size),
        on_disk: true,
        calls: 0,
        tokens: 0,
        last_seen: dayOfMs(st.mtimeMs, offsetMin),
        price_label: isEmbed ? "محلي (Embedding)" : "محلي",
        path: fp,
        note: isEmbed ? "نموذج تضمين (Embeddings) مدمج مع LM Studio" : "نموذج محلي في LM Studio",
      });
    }
  }

  // 3) Standalone local model folders
  const candidateRoots = [];
  const seenRootLower = new Set();
  const pushRoot = (label, dir) => {
    const low = dir.toLowerCase();
    if (seenRootLower.has(low)) return;
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        seenRootLower.add(low);
        candidateRoots.push([label, dir]);
      }
    } catch {}
  };

  if (process.platform === "win32") {
    for (const drv of ["C", "D", "E", "F", "G"]) {
      for (const sub of ["ai", "AI", "models", "LMStudio", "GGUF"]) {
        pushRoot("Local Weights", `${drv}:\\${sub}`);
      }
    }
  } else {
    pushRoot("Local Weights", path.join(HOME, "ai"));
    pushRoot("Local Weights", path.join(HOME, "models"));
  }
  if (process.env.HF_HOME) pushRoot("HuggingFace", path.join(process.env.HF_HOME, "hub"));
  pushRoot("HuggingFace", path.join(HOME, ".cache", "huggingface", "hub"));

  const seenDirs = new Set();
  for (const [toolLabel, root] of candidateRoots) {
    const checkDirs = [root];
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.isDirectory() && !["llama.cpp", ".git", "__pycache__"].includes(ent.name.toLowerCase())) {
          checkDirs.push(path.join(root, ent.name));
        }
      }
    } catch {
      continue;
    }

    for (const dir of checkDirs) {
      let norm;
      try { norm = fs.realpathSync(dir).toLowerCase(); } catch { continue; }
      if (seenDirs.has(norm)) continue;

      let weights = [];
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const ext = path.extname(ent.name).toLowerCase();
          if (!WEIGHT_EXTS.includes(ext)) continue;
          const fp = path.join(dir, ent.name);
          const st = fs.statSync(fp);
          if (st.size >= 10 * 1024 * 1024) weights.push({ fp, ext, size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {
        continue;
      }
      if (!weights.length) continue;

      seenDirs.add(norm);
      const totBytes = weights.reduce((acc, w) => acc + w.size, 0);
      diskBytesTotal += totBytes;

      let modelName = path.basename(dir);
      let archNote = `${weights.length} ملف أوزان (${weights[0].ext})`;
      const cfg = safeReadJson(path.join(dir, "config.json"));
      if (cfg && typeof cfg === "object") {
        if (cfg.model_name) modelName = String(cfg.model_name);
        const arch = Array.isArray(cfg.architectures) ? cfg.architectures[0] || "" : "";
        const dtype = cfg.dtype || "";
        const merged = [arch, dtype].filter(Boolean).join(" · ");
        if (merged) archNote = merged;
      }
      if (fs.existsSync(path.join(dir, "llama.cpp"))) archNote += " · يوجد llama.cpp";
      const maxMt = Math.max(...weights.map((w) => w.mtimeMs));

      items.push({
        id: modelName,
        name: modelName.split("/").pop(),
        category: "local",
        tool: toolLabel,
        status: "on_disk",
        status_label: "على القرص",
        size_bytes: totBytes,
        size_label: fmtSize(totBytes),
        on_disk: true,
        calls: 0,
        tokens: 0,
        last_seen: dayOfMs(maxMt, offsetMin),
        price_label: "محلي",
        path: dir,
        note: archNote,
      });
    }
  }

  return [items, diskBytesTotal];
}

function scanUsedModels(offsetMin, tzOffset, rateDoc) {
  const agg = new Map();
  const globalEnums = loadEnumMap();

  // 1) Historical Antigravity cache
  const cache = safeReadJson(T3_AG_CACHE);
  if (cache && cache.databases && typeof cache.databases === "object") {
    const strings = Array.isArray(cache.strings) ? cache.strings : [];
    for (const ent of Object.values(cache.databases)) {
      if (!ent || typeof ent !== "object") continue;
      const enumToName = { ...globalEnums };
      for (const pair of ent.m || []) {
        if (Array.isArray(pair) && pair.length === 2) {
          const [eid, sidx] = pair;
          if (Number.isInteger(sidx) && sidx >= 0 && sidx < strings.length && strings[sidx]) {
            enumToName[eid] = strings[sidx];
          }
        }
      }
      for (const cRec of ent.c || []) {
        if (!Array.isArray(cRec) || cRec.length < 10) continue;
        const tsMs = Number(cRec[0] || 0);
        const eid = Number(cRec[9] || 0);
        if (eid === 0 || eid === 1050) continue;
        const mname = enumToName[eid] || `ag-enum-${eid}`;
        const toks = Number(cRec[3] || 0) + Number(cRec[4] || 0) + Number(cRec[5] || 0) + Number(cRec[6] || 0);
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

  // 2) Live Antigravity + Codex (last 90 days)
  try {
    const rep = collectReport({ days: 90, provider: "all", tzOffset });
    for (const m of rep.models.window || []) {
      if (m.model === "ag-enum-0" || m.model === "ag-enum-1050") continue;
      const tool = m.provider === "antigravity" ? "Antigravity" : "Codex";
      const key = `${tool}\0${m.model}`;
      let lastDay = "";
      for (const s of rep.sessions.window || []) {
        if (s.provider === m.provider && s.models.includes(m.model)) {
          const dm = s.days.length ? s.days[s.days.length - 1] : "";
          if (dm > lastDay) lastDay = dm;
        }
      }
      let lastMs = 0;
      if (lastDay) {
        const [y, mo, d] = lastDay.split("-").map(Number);
        lastMs = Date.UTC(y, mo - 1, d) - offsetMin * 60_000;
      }
      const prev = agg.get(key);
      if (!prev || m.total_all > prev.tokens || lastMs > prev.lastMs) {
        agg.set(key, {
          calls: Math.max(m.calls, prev ? prev.calls : 0),
          tokens: Math.max(m.total_all, prev ? prev.tokens : 0),
          lastMs: Math.max(lastMs, prev ? prev.lastMs : 0),
          errors: 0,
          note: `آخر 90 يوم: ${m.calls} استدعاء · كاش ${m.cache_hit_pct.toFixed(1)}%`,
        });
      }
    }
  } catch {}

  // 3) Qwen Code usage_record.jsonl
  try {
    if (fs.existsSync(QWEN_USAGE)) {
      for (const line of fs.readFileSync(QWEN_USAGE, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        const obj = JSON.parse(line);
        const tsMs = Number(obj.timestamp || 0);
        for (const [mname, md] of Object.entries(obj.models || {})) {
          if (!md || typeof md !== "object") continue;
          const key = `Qwen Code\0${mname}`;
          let b = agg.get(key);
          if (!b) {
            b = { calls: 0, tokens: 0, lastMs: 0, errors: 0, note: "" };
            agg.set(key, b);
          }
          b.calls += Number(md.requests || 0);
          b.errors += Number(md.errors || 0);
          b.tokens += Number(md.totalTokens || 0);
          if (tsMs > b.lastMs) b.lastMs = tsMs;
          b.note = b.errors ? `${b.calls} محاولة (${b.errors} خطأ)` : `${b.calls} طلب`;
        }
      }
    }
  } catch {}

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
      last_seen: b.lastMs ? dayOfMs(b.lastMs, offsetMin) : "",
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

  const [localItems, diskBytesTotal] = scanLocalWeights(offsetMin);
  const usedItems = scanUsedModels(offsetMin, tzOffset, rateDoc);
  const catalogItems = scanCatalogModels(offsetMin, rateDoc);
  const tools = scanInstalledTools(offsetMin);

  const allItems = [...localItems, ...usedItems, ...catalogItems];
  const uniqueIds = new Set(allItems.map((it) => it.id.toLowerCase()));
  const availableTools = [...new Set(allItems.map((it) => it.tool))].sort();

  return {
    generated_at: formatNowStr(Date.now(), offsetMin),
    tz_label: fmtTzLabel(offsetMin),
    scan_ms: Date.now() - t0,
    summary: {
      total_entries: allItems.length,
      unique_models: uniqueIds.size,
      local_count: localItems.length,
      local_on_disk: localItems.filter((x) => x.on_disk).length,
      local_disk_bytes: diskBytesTotal,
      local_disk_label: fmtSize(diskBytesTotal),
      used_count: usedItems.length,
      catalog_count: catalogItems.length,
      tools_count: tools.length,
    },
    available_tools: availableTools,
    installed_tools: tools,
    items: allItems,
  };
}

module.exports = { collectDeviceModels };
