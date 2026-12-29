"use strict";

const vscode = require("vscode");
const cp = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Worker } = require("node:worker_threads");
const { hasNativeSqlite } = require("./lib/scanner");

let active = false;
let statusBarItem = null;
let dashboardPanel = null;
let sidebarProvider = null;
let refreshTimer = null;
let cachedPython = null;
let lastSummary = null;
let summaryVersion = 0;
let scanWorker = null;
const pendingScans = new Map();
const periods = new Set(["today", "yesterday", "week", "month", "quarter"]);

function stopWorker(worker, reason) {
  if (!worker || worker !== scanWorker) return;
  scanWorker = null;
  for (const job of pendingScans.values()) {
    clearTimeout(job.timer);
    job.reject(reason);
  }
  pendingScans.clear();
  return worker.terminate();
}

function startWorker() {
  const worker = new Worker(path.join(__dirname, "lib", "scan-worker.js"));
  worker.on("message", ({ id, data, error }) => {
    if (worker !== scanWorker) return;
    const job = pendingScans.get(id);
    if (!job) return;
    pendingScans.delete(id);
    clearTimeout(job.timer);
    if (error !== undefined) job.reject(new Error(error));
    else job.resolve(data);
  });
  worker.on("error", (err) => stopWorker(worker, err));
  worker.on("messageerror", (err) => stopWorker(worker, err));
  worker.on("exit", (code) => stopWorker(worker, new Error(`توقّف فحص السجلات (${code}).`)));
  return worker;
}

function runScan(command, options) {
  if (!active) throw new Error("الإضافة غير نشطة.");
  // Identical requests share one scan. The worker processes different scans serially.
  const id = JSON.stringify([command, options]);
  const pending = pendingScans.get(id);
  if (pending) return pending.promise;
  const worker = (scanWorker ??= startWorker());
  const job = {};
  job.promise = new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
  });
  // End before the webview's 46s request timeout, even if a synchronous scan hangs.
  job.timer = setTimeout(() => stopWorker(worker, new Error("انتهت مهلة فحص السجلات.")), 45000);
  pendingScans.set(id, job);
  try {
    worker.postMessage({ id, command, options });
  } catch (err) {
    stopWorker(worker, err);
  }
  return job.promise;
}

function getConfig() {
  return vscode.workspace.getConfiguration("aiUsesReport");
}

function fmtTok(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 100e6 ? 1 : 2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 100e3 ? 0 : 1)}K`;
  return String(Math.round(v));
}

function resolveLanguage() {
  const cfg = getConfig().get("language") || "auto";
  if (cfg === "ar" || cfg === "en") return cfg;
  const envLang = String(vscode.env?.language || "").toLowerCase();
  if (envLang.startsWith("en")) return "en";
  return "ar";
}

function fmtCost(period, lang = "ar") {
  const isEn = lang === "en";
  if (period.calls > 0 && (period.cost_usd == null || period.unpriced_calls >= period.calls)) {
    return isEn ? "Unavailable" : "غير متاحة";
  }
  const amount = `≈$${Number(period.cost_usd || 0).toFixed(2)}`;
  return period.unpriced_calls > 0 ? `${amount} (${isEn ? "partial" : "جزئية"})` : amount;
}

function miniBar(ratio, width = 8) {
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  return "▓".repeat(filled) + "░".repeat(width - filled);
}

function makeNonce() {
  return crypto.randomBytes(16).toString("base64");
}

function probePython(cmd, baseArgs) {
  return new Promise((resolve) => {
    cp.execFile(
      cmd,
      [...baseArgs, "--version"],
      { windowsHide: true, timeout: 4000, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err && `${stdout}${stderr}`.toLowerCase().includes("python")) {
          resolve({ cmd, baseArgs });
        } else {
          resolve(null);
        }
      }
    );
  });
}

async function resolvePython(force = false) {
  const cfgPath = (getConfig().get("pythonPath") || "").trim();
  if (cfgPath) {
    return { cmd: cfgPath, baseArgs: ["-X", "utf8"] };
  }
  if (!force && cachedPython) return cachedPython;

  const candidates = [];
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || "";
    if (localApp) {
      const direct = path.join(localApp, "Python", "bin", "python.exe");
      if (fs.existsSync(direct)) {
        candidates.push([direct, ["-X", "utf8"]]);
      }
    }
    candidates.push(["python", ["-X", "utf8"]]);
    candidates.push(["python3", ["-X", "utf8"]]);
    candidates.push(["py", ["-3", "-X", "utf8"]]);
  } else {
    candidates.push(["python3", ["-X", "utf8"]]);
    candidates.push(["python", ["-X", "utf8"]]);
  }

  for (const [cmd, args] of candidates) {
    const hit = await probePython(cmd, args);
    if (hit) {
      cachedPython = hit;
      return hit;
    }
  }
  throw new Error(
    "لم يُعثَر على Python 3. ثبّت Python أو حدّد المسار عبر الإعداد aiUsesReport.pythonPath."
  );
}

function resolveBridgeScript(context) {
  // Packaged VSIX keeps backend/ inside extensionPath; dev mode falls back to parent repo
  const bundled = path.join(context.extensionPath, "backend", "bridge.py");
  if (fs.existsSync(bundled)) return bundled;
  const sibling = path.join(context.extensionPath, "..", "backend", "bridge.py");
  if (fs.existsSync(sibling)) return sibling;
  throw new Error("ملف backend/bridge.py غير موجود داخل الإضافة.");
}

function resolveStaticDir(context) {
  const bundled = path.join(context.extensionPath, "static");
  if (fs.existsSync(bundled)) return bundled;
  const sibling = path.join(context.extensionPath, "..", "static");
  if (fs.existsSync(sibling)) return sibling;
  throw new Error("مجلد static غير موجود داخل الإضافة.");
}

async function runBridge(context, subArgs, expectBuffer = false) {
  const py = await resolvePython(false);
  const script = resolveBridgeScript(context);
  const tzOffset = getConfig().get("timezoneOffsetHours");
  const extra =
    tzOffset !== null && tzOffset !== undefined && tzOffset !== "" && !Number.isNaN(Number(tzOffset))
      ? ["--tz", String(Number(tzOffset))]
      : [];

  return new Promise((resolve, reject) => {
    cp.execFile(
      py.cmd,
      [...py.baseArgs, script, ...subArgs, ...extra],
      {
        windowsHide: true,
        timeout: 45000,
        maxBuffer: 48 * 1024 * 1024,
        encoding: expectBuffer ? "buffer" : "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (expectBuffer ? stderr?.toString("utf8") : stderr) || err.message;
          reject(new Error(msg.trim() || "فشل تشغيل محلّل البيانات."));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function runBridgeJson(context, subArgs) {
  const out = await runBridge(context, subArgs, false);
  return JSON.parse(out);
}

function updateStatusBar(summary, errorMsg) {
  if (!statusBarItem) return;
  const lang = resolveLanguage();
  const isEn = lang === "en";
  if (errorMsg) {
    statusBarItem.text = "$(warning) AI Tokens";
    statusBarItem.tooltip = isEn
      ? `AiUsesReport: ${errorMsg}\nClick to retry or open the dashboard.`
      : `AiUsesReport: ${errorMsg}\nانقر لإعادة المحاولة أو فتح اللوحة.`;
    statusBarItem.show();
    return;
  }
  if (!summary) {
    statusBarItem.text = "$(pulse) AI Tokens...";
    statusBarItem.show();
    return;
  }

  const metric = getConfig().get("statusBarMetric") || "total";
  const t = summary.periods.today;
  const y = summary.periods.yesterday;
  const w = summary.periods.week;
  const b5 = summary.burn_rate?.last_5h;
  const warnings = summary.warnings || [];

  let text = "";
  if (metric === "fresh") text = isEn ? `${fmtTok(t.fresh_io)} fresh` : `${fmtTok(t.fresh_io)} جديد`;
  else if (metric === "cost") text = isEn ? `Today ${fmtCost(t, lang)}` : `تكلفة اليوم ${fmtCost(t, lang)}`;
  else if (metric === "calls") text = isEn ? `${t.calls} calls` : `${t.calls} طلب`;
  else if (metric === "rate5h") text = `5h ${fmtTok(b5?.total_all || 0)}`;
  else text = isEn ? `${fmtTok(t.total_all)} today` : `${fmtTok(t.total_all)} اليوم`;

  statusBarItem.text = `${warnings.length ? "$(warning)" : "$(pulse)"} ${text}`;
  const lines = isEn
    ? [
        `**AiUsesReport** (${summary.generated_at})`,
        "",
        `- **Today:** \`${fmtTok(t.total_all)}\` total · \`${fmtTok(t.fresh_io)}\` fresh+out · ${t.calls} calls · ${fmtCost(t, lang)}`,
        `- **Yesterday:** \`${fmtTok(y.total_all)}\` total · ${y.calls} calls · ${fmtCost(y, lang)}`,
        `- **Last 7d:** \`${fmtTok(w.total_all)}\` total · cache \`${w.cache_hit_pct.toFixed(1)}%\` · ${fmtCost(w, lang)}`,
      ]
    : [
        `**AiUsesReport** (${summary.generated_at})`,
        "",
        `- **اليوم:** \`${fmtTok(t.total_all)}\` إجمالي · \`${fmtTok(t.fresh_io)}\` جديد+إخراج · ${t.calls} طلب · التكلفة ${fmtCost(t, lang)}`,
        `- **أمس:** \`${fmtTok(y.total_all)}\` إجمالي · ${y.calls} طلب · التكلفة ${fmtCost(y, lang)}`,
        `- **آخر 7 أيام:** \`${fmtTok(w.total_all)}\` إجمالي · كاش \`${w.cache_hit_pct.toFixed(1)}%\` · التكلفة ${fmtCost(w, lang)}`,
      ];
  if (b5) {
    const ratio = w.total_all > 0 ? b5.total_all / Math.max(1, w.total_all / 7) : 0;
    lines.push(
      isEn
        ? `- **Last 5h:** \`${miniBar(Math.min(1, ratio))}\` \`${fmtTok(b5.total_all)}\` (${fmtTok(b5.rate_per_hour_total || 0)}/hr)`
        : `- **آخر 5 ساعات:** \`${miniBar(Math.min(1, ratio))}\` \`${fmtTok(b5.total_all)}\` (${fmtTok(b5.rate_per_hour_total || 0)}/س)`
    );
  }
  lines.push("", isEn ? "_Click to open the full dashboard._" : "_انقر لفتح لوحة التقارير الكاملة._");
  const tip = new vscode.MarkdownString(lines.join("\n"));
  if (warnings.length) {
    tip.appendText(`\n\n${isEn ? "Scan warnings" : "تنبيهات الفحص"} (${warnings.length})\n${warnings.slice(0, 3).join("\n")}`);
  }
  statusBarItem.tooltip = tip;
  statusBarItem.show();
}

function getConfiguredTzOffset() {
  const tzOffset = getConfig().get("timezoneOffsetHours");
  return tzOffset !== null && tzOffset !== undefined && tzOffset !== "" && !Number.isNaN(Number(tzOffset))
    ? Number(tzOffset)
    : null;
}

async function fetchStatsData(context, days, provider) {
  const tzOffset = getConfiguredTzOffset();
  const safeDays = Math.max(1, Math.min(365, Number(days || 7)));
  const safeProvider = ["all", "antigravity", "codex", "claude", "deepseek"].includes(provider) ? provider : "all";
  if (hasNativeSqlite()) {
    return runScan("stats", { days: safeDays, provider: safeProvider, tzOffset });
  }
  return runBridgeJson(context, ["stats", "--days", String(safeDays), "--provider", safeProvider]);
}

async function fetchSummaryData(context) {
  const tzOffset = getConfiguredTzOffset();
  if (hasNativeSqlite()) {
    return runScan("summary", { tzOffset });
  }
  return runBridgeJson(context, ["summary"]);
}

async function fetchModelsData(context) {
  const tzOffset = getConfiguredTzOffset();
  if (hasNativeSqlite()) {
    return runScan("models", { tzOffset });
  }
  return runBridgeJson(context, ["models"]);
}

async function fetchCsvBuffer(context, days, provider, period) {
  const tzOffset = getConfiguredTzOffset();
  const safeDays = Math.max(1, Math.min(365, Number(days || 30)));
  const safeProvider = ["all", "antigravity", "codex", "claude", "deepseek"].includes(provider) ? provider : "all";
  if (hasNativeSqlite()) {
    return runScan("csv", { days: safeDays, provider: safeProvider, tzOffset, period });
  }
  const args = ["csv", "--days", String(safeDays), "--provider", safeProvider];
  if (period) args.push("--period", period);
  return runBridge(context, args, true);
}

async function refreshSummary(context, silent = false) {
  const version = ++summaryVersion;
  const lang = resolveLanguage();
  try {
    const summary = await fetchSummaryData(context);
    if (version !== summaryVersion) return;
    lastSummary = summary;
    updateStatusBar(summary, null);
    if (sidebarProvider) sidebarProvider.postSummary(summary, null, lang);
    return summary;
  } catch (err) {
    if (version !== summaryVersion) return;
    lastSummary = null;
    const msg = err instanceof Error ? err.message : String(err);
    updateStatusBar(null, msg);
    if (sidebarProvider) sidebarProvider.postSummary(null, msg, lang);
    if (!silent) {
      vscode.window.showErrorMessage(`AiUsesReport: ${msg}`);
    }
    return null;
  }
}

async function handleExportCsv(context, days, provider, period) {
  const lang = resolveLanguage();
  const safeDays = Number(days || getConfig().get("defaultDays") || 30);
  const safeProvider = ["all", "antigravity", "codex", "claude", "deepseek"].includes(provider) ? provider : "all";
  const selectedPeriod = periods.has(period) ? period : undefined;
  const defaultName = `ai-usage-${safeProvider}-${selectedPeriod || safeDays + "d"}.csv`;
  const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const defaultUri = wsFolder
    ? vscode.Uri.joinPath(wsFolder, defaultName)
    : vscode.Uri.file(path.join(require("os").homedir(), "Downloads", defaultName));

  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { CSV: ["csv"] },
    saveLabel: lang === "en" ? "Save CSV" : "حفظ التقرير",
  });
  if (!target || !active) return;

  try {
    const buf = await fetchCsvBuffer(context, safeDays, safeProvider, selectedPeriod);
    await vscode.workspace.fs.writeFile(target, new Uint8Array(buf));
    vscode.window.showInformationMessage(lang === "en" ? `Saved report: ${target.fsPath}` : `تم حفظ التقرير: ${target.fsPath}`);
  } catch (err) {
    vscode.window.showErrorMessage(lang === "en" ? `CSV export failed: ${err.message}` : `تعذّر تصدير CSV: ${err.message}`);
  }
}

async function handleExportHtml(html, filename) {
  const lang = resolveLanguage();
  const safeName = path.basename(String(filename || "ai-usage-report.html")).replace(/[^A-Za-z0-9._-]/g, "-");
  const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const defaultUri = wsFolder
    ? vscode.Uri.joinPath(wsFolder, safeName)
    : vscode.Uri.file(path.join(require("os").homedir(), "Downloads", safeName));
  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { HTML: ["html"] },
    saveLabel: lang === "en" ? "Save HTML Report" : "حفظ تقرير HTML",
  });
  if (!target || !active) return false;
  await vscode.workspace.fs.writeFile(target, Buffer.from(String(html || ""), "utf8"));
  vscode.window.showInformationMessage(lang === "en" ? `Saved HTML report: ${target.fsPath}` : `تم حفظ تقرير HTML: ${target.fsPath}`);
  return true;
}

function getThemeKindString() {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight
    ? "light"
    : "dark";
}

function buildDashboardHtml(webview, context, initialView) {
  const staticDir = resolveStaticDir(context);
  const mediaDir = path.join(context.extensionPath, "media");
  const rawHtml = fs.readFileSync(path.join(staticDir, "index.html"), "utf8");
  const stylesUri = webview.asWebviewUri(vscode.Uri.file(path.join(staticDir, "styles.css")));
  const i18nUri = webview.asWebviewUri(vscode.Uri.file(path.join(staticDir, "i18n.js")));
  const bridgeUri = webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, "vscode-bridge.js")));
  const appUri = webview.asWebviewUri(vscode.Uri.file(path.join(staticDir, "app.js")));
  const nonce = makeNonce();
  const theme = getThemeKindString();
  const lang = resolveLanguage();
  const initViewSafe = initialView === "models" ? "models" : "usage";

  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
    `font-src ${webview.cspSource}`,
  ].join("; ");

  const bootScript = `<script nonce="${nonce}">window.__VSCODE_THEME__=${JSON.stringify(
    theme
  )};window.__INITIAL_VIEW__=${JSON.stringify(initViewSafe)};window.__INITIAL_LANG__=${JSON.stringify(
    lang
  )};</script>`;

  return rawHtml
    .replace(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<meta name="viewport" content="width=device-width, initial-scale=1">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`
    )
    .replace('<link rel="stylesheet" href="/styles.css">', `<link rel="stylesheet" href="${stylesUri}">`)
    .replace(
      '<script src="/i18n.js"></script>\n  <script src="/app.js"></script>',
      `${bootScript}\n  <script nonce="${nonce}" src="${i18nUri}"></script>\n  <script nonce="${nonce}" src="${bridgeUri}"></script>\n  <script nonce="${nonce}" src="${appUri}"></script>`
    );
}

function openDashboard(context, initialView = "usage") {
  if (dashboardPanel) {
    dashboardPanel.reveal(vscode.ViewColumn.One);
    dashboardPanel.webview.postMessage({ type: "setView", view: initialView });
    return;
  }

  const staticDir = resolveStaticDir(context);
  const mediaDir = path.join(context.extensionPath, "media");

  const lang = resolveLanguage();
  dashboardPanel = vscode.window.createWebviewPanel(
    "aiUsesReport.dashboard",
    lang === "en" ? "AiUsesReport — AI Token Usage" : "AiUsesReport — تقرير استهلاك التوكنز",
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.file(staticDir), vscode.Uri.file(mediaDir)],
    }
  );
  dashboardPanel.iconPath = vscode.Uri.file(path.join(mediaDir, "icon.png"));
  dashboardPanel.webview.html = buildDashboardHtml(dashboardPanel.webview, context, initialView);

  const themeSub = vscode.window.onDidChangeActiveColorTheme(() => {
    if (dashboardPanel) {
      dashboardPanel.webview.postMessage({ type: "themeChanged", theme: getThemeKindString() });
    }
  });

  // A closed and reopened panel starts its own message IDs at 1.
  const panel = dashboardPanel;
  const respond = (message) => {
    if (dashboardPanel === panel) panel.webview.postMessage(message);
  };
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (dashboardPanel !== panel || !msg || typeof msg !== "object") return;
    if (msg.type === "fetchStats") {
      try {
        const days = Math.max(1, Math.min(365, Number(msg.days || 7)));
        const provider = ["all", "antigravity", "codex", "claude", "deepseek"].includes(msg.provider) ? msg.provider : "all";
        const version = provider === "all" ? ++summaryVersion : null;
        const data = await fetchStatsData(context, days, provider);
        respond({ type: "apiResponse", id: msg.id, ok: true, data });
        if (version === summaryVersion) {
          lastSummary = {
            generated_at: data.generated_at,
            tz_label: data.tz_label,
            today: data.today,
            yesterday: data.yesterday,
            scan_ms: data.scan_ms,
            warnings: data.warnings || [],
            burn_rate: data.burn_rate,
            previous_periods: data.previous_periods,
            providers_week: data.providers_week,
            periods: {
              today: data.periods.today,
              yesterday: data.periods.yesterday,
              week: data.periods.week,
            },
            top_models_week: (data.models.week || []).slice(0, 5),
            top_projects_week: (data.projects?.week || []).slice(0, 5),
          };
          updateStatusBar(lastSummary, null);
          if (sidebarProvider) sidebarProvider.postSummary(lastSummary, null, resolveLanguage());
        }
      } catch (err) {
        respond({
          type: "apiResponse",
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === "fetchModels") {
      try {
        const data = await fetchModelsData(context);
        respond({ type: "apiResponse", id: msg.id, ok: true, data });
      } catch (err) {
        respond({
          type: "apiResponse",
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === "exportCsv") {
      await handleExportCsv(context, msg.days, msg.provider, msg.period);
      return;
    }

    if (msg.type === "exportHtml") {
      try {
        const saved = await handleExportHtml(msg.html, msg.filename);
        respond({ type: "apiResponse", id: msg.id, ok: true, data: { saved } });
      } catch (err) {
        respond({ type: "apiResponse", id: msg.id, ok: false, error: err.message });
      }
      return;
    }

    if (msg.type === "copyText" && typeof msg.text === "string") {
      try {
        await vscode.env.clipboard.writeText(msg.text);
        respond({ type: "apiResponse", id: msg.id, ok: true, data: { copied: true } });
      } catch (err) {
        respond({ type: "apiResponse", id: msg.id, ok: false, error: err.message });
      }
    }
  });

  dashboardPanel.onDidDispose(() => {
    themeSub.dispose();
    dashboardPanel = null;
  });
}

class SidebarViewProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = null;
    });
    const mediaDir = path.join(this.context.extensionPath, "media");
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(mediaDir)],
    };
    const nonce = makeNonce();
    const scriptUri = webviewView.webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, "sidebar.js")));
    const csp = [
      "default-src 'none'",
      `style-src ${webviewView.webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");

    webviewView.webview.html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 12px;
    font-family: var(--vscode-font-family, "Segoe UI", Tahoma, sans-serif);
    font-size: 12.5px;
    color: var(--vscode-foreground);
    background: transparent;
    line-height: 1.45;
  }
  .num {
    font-family: var(--vscode-editor-font-family, Consolas, monospace);
    font-variant-numeric: tabular-nums;
    direction: ltr;
    unicode-bidi: isolate;
  }
  .stack { display: flex; flex-direction: column; gap: 10px; }
  .card {
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.25));
    border-radius: 6px;
    padding: 10px 12px;
    background: var(--vscode-editorWidget-background, rgba(128,128,128,0.06));
  }
  .lbl { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .big { font-size: 20px; font-weight: 700; margin-top: 2px; display: block; text-align: start; }
  .row { display: flex; justify-content: space-between; gap: 8px; font-size: 11.5px; margin-top: 4px; }
  .bar { height: 5px; border-radius: 999px; background: rgba(128,128,128,0.22); overflow: hidden; margin-top: 4px; }
  .bar > span { display: block; height: 100%; border-radius: 999px; }
  .bar-ag { background: #4f8bff; }
  .bar-cx { background: #2dd4bf; }
  .bar-cl { background: #a78bfa; }
  .bar-ds { background: #f472b6; }
  details.card { padding: 8px 12px; }
  details.card > summary {
    cursor: pointer;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground);
    list-style: none;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  details.card > summary::-webkit-details-marker { display: none; }
  details.card > summary::after { content: "▾"; font-size: 10px; opacity: 0.7; }
  details.card:not([open]) > summary::after { content: "▸"; }
  .models { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
  .m-row { display: flex; justify-content: space-between; gap: 6px; font-size: 11px; }
  .m-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: ltr; unicode-bidi: isolate; }
  button {
    width: 100%;
    padding: 7px 10px;
    border-radius: 4px;
    border: 1px solid var(--vscode-button-border, transparent);
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.18));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
  }
  button.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  button:hover { opacity: 0.92; }
  .err { color: var(--vscode-errorForeground); font-size: 11.5px; }
  .err, [role="status"] { overflow-wrap: anywhere; }
  [role="status"] strong { color: var(--vscode-editorWarning-foreground); }
  .meta { font-size: 10.5px; color: var(--vscode-descriptionForeground); text-align: center; }
</style>
</head>
<body>
  <div class="stack">
    <div id="content" class="stack">
      <div class="card"><div class="lbl">جاري قراءة السجلات المحلية...</div></div>
    </div>
    <button type="button" id="openDashBtn" class="primary">فتح التقرير الكامل</button>
    <button type="button" id="openModelsBtn">عرض جميع النماذج</button>
    <button type="button" id="refreshBtn">تحديث الآن</button>
    <button type="button" id="exportBtn">تصدير CSV</button>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;

    webviewView.webview.onDidReceiveMessage((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "openDashboard") openDashboard(this.context, "usage");
      else if (msg.type === "openModels") openDashboard(this.context, "models");
      else if (msg.type === "refresh") refreshSummary(this.context, false);
      else if (msg.type === "exportCsv") handleExportCsv(this.context, getConfig().get("defaultDays") || 30, "all");
      else if (msg.type === "ready") {
        if (lastSummary) this.postSummary(lastSummary, null, resolveLanguage());
        else refreshSummary(this.context, true);
      }
    });
  }

  postSummary(summary, errorMsg, lang) {
    if (!this.view) return;
    this.view.webview.postMessage({ type: "summary", summary, error: errorMsg, lang: lang || resolveLanguage() });
  }
}

function scheduleAutoRefresh(context) {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  const sec = Number(getConfig().get("refreshIntervalSeconds") ?? 120);
  if (sec > 0) {
    refreshTimer = setInterval(() => {
      refreshSummary(context, true);
    }, Math.max(15, sec) * 1000);
  }
}

function activate(context) {
  active = true;
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = "aiUsesReport.openDashboard";
  statusBarItem.text = "$(pulse) AI Tokens";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  sidebarProvider = new SidebarViewProvider(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("aiUsesReport.sidebar", sidebarProvider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("aiUsesReport.openDashboard", () => openDashboard(context, "usage")),
    vscode.commands.registerCommand("aiUsesReport.openModels", () => openDashboard(context, "models")),
    vscode.commands.registerCommand("aiUsesReport.refresh", async () => {
      cachedPython = null;
      await refreshSummary(context, false);
      if (dashboardPanel) {
        dashboardPanel.webview.postMessage({ type: "forceRefresh" });
      }
    }),
    vscode.commands.registerCommand("aiUsesReport.exportCsv", () =>
      handleExportCsv(context, getConfig().get("defaultDays") || 30, "all")
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("aiUsesReport")) {
        cachedPython = null;
        scheduleAutoRefresh(context);
        refreshSummary(context, true);
        if (dashboardPanel && e.affectsConfiguration("aiUsesReport.language")) {
          dashboardPanel.webview.postMessage({ type: "langChanged", lang: resolveLanguage() });
        }
      }
    })
  );

  scheduleAutoRefresh(context);
  refreshSummary(context, true);
}

function deactivate() {
  active = false;
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  summaryVersion++;
  statusBarItem = null;
  sidebarProvider = null;
  dashboardPanel = null;
  lastSummary = null;
  return stopWorker(scanWorker, new Error("توقّف فحص السجلات عند إغلاق الإضافة."));
}

module.exports = { activate, deactivate };
