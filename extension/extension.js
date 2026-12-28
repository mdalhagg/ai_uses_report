"use strict";

const vscode = require("vscode");
const cp = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const nativeScanner = require("./lib/scanner");
const nativeInventory = require("./lib/inventory");

let statusBarItem = null;
let dashboardPanel = null;
let sidebarProvider = null;
let refreshTimer = null;
let cachedPython = null;
let lastSummary = null;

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

function fmtUsd(v) {
  return `$${Number(v || 0).toFixed(2)}`;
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
  if (errorMsg) {
    statusBarItem.text = "$(warning) AI Tokens";
    statusBarItem.tooltip = `AiUsesReport: ${errorMsg}\nانقر لإعادة المحاولة أو فتح اللوحة.`;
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

  let text = "";
  if (metric === "fresh") text = `$(pulse) ${fmtTok(t.fresh_io)} جديد`;
  else if (metric === "cost") text = `$(pulse) ${fmtUsd(t.cost_usd)} اليوم`;
  else if (metric === "calls") text = `$(pulse) ${t.calls} طلب`;
  else text = `$(pulse) ${fmtTok(t.total_all)} اليوم`;

  statusBarItem.text = text;
  const tip = new vscode.MarkdownString(
    [
      `**AiUsesReport** (${summary.generated_at})`,
      "",
      `- **اليوم:** \`${fmtTok(t.total_all)}\` إجمالي · \`${fmtTok(t.fresh_io)}\` جديد+إخراج · ${t.calls} طلب · ≈${fmtUsd(t.cost_usd)}`,
      `- **أمس:** \`${fmtTok(y.total_all)}\` إجمالي · ${y.calls} طلب · ≈${fmtUsd(y.cost_usd)}`,
      `- **آخر 7 أيام:** \`${fmtTok(w.total_all)}\` إجمالي · كاش \`${w.cache_hit_pct.toFixed(1)}%\` · ≈${fmtUsd(w.cost_usd)}`,
      "",
      "_انقر لفتح لوحة التقارير الكاملة._",
    ].join("\n")
  );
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
  const safeProvider = ["all", "antigravity", "codex"].includes(provider) ? provider : "all";
  if (nativeScanner.hasNativeSqlite()) {
    return nativeScanner.collectReport({ days: safeDays, provider: safeProvider, tzOffset });
  }
  return runBridgeJson(context, ["stats", "--days", String(safeDays), "--provider", safeProvider]);
}

async function fetchSummaryData(context) {
  const tzOffset = getConfiguredTzOffset();
  if (nativeScanner.hasNativeSqlite()) {
    return nativeScanner.collectSummary({ tzOffset });
  }
  return runBridgeJson(context, ["summary"]);
}

async function fetchModelsData(context) {
  const tzOffset = getConfiguredTzOffset();
  if (nativeScanner.hasNativeSqlite()) {
    return nativeInventory.collectDeviceModels({ tzOffset });
  }
  return runBridgeJson(context, ["models"]);
}

async function fetchCsvBuffer(context, days, provider) {
  const tzOffset = getConfiguredTzOffset();
  const safeDays = Math.max(1, Math.min(365, Number(days || 30)));
  const safeProvider = ["all", "antigravity", "codex"].includes(provider) ? provider : "all";
  if (nativeScanner.hasNativeSqlite()) {
    return nativeScanner.exportCsvBuffer({ days: safeDays, provider: safeProvider, tzOffset });
  }
  return runBridge(context, ["csv", "--days", String(safeDays), "--provider", safeProvider], true);
}

async function refreshSummary(context, silent = false) {
  try {
    const summary = await fetchSummaryData(context);
    lastSummary = summary;
    updateStatusBar(summary, null);
    if (sidebarProvider) sidebarProvider.postSummary(summary, null);
    return summary;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    updateStatusBar(null, msg);
    if (sidebarProvider) sidebarProvider.postSummary(null, msg);
    if (!silent) {
      vscode.window.showErrorMessage(`AiUsesReport: ${msg}`);
    }
    return null;
  }
}

async function handleExportCsv(context, days, provider) {
  const safeDays = Number(days || getConfig().get("defaultDays") || 30);
  const safeProvider = ["all", "antigravity", "codex"].includes(provider) ? provider : "all";
  const defaultName = `ai-usage-${safeProvider}-${safeDays}d.csv`;
  const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const defaultUri = wsFolder
    ? vscode.Uri.joinPath(wsFolder, defaultName)
    : vscode.Uri.file(path.join(require("os").homedir(), "Downloads", defaultName));

  const target = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { CSV: ["csv"] },
    saveLabel: "حفظ التقرير",
  });
  if (!target) return;

  try {
    const buf = await fetchCsvBuffer(context, safeDays, safeProvider);
    await vscode.workspace.fs.writeFile(target, new Uint8Array(buf));
    vscode.window.showInformationMessage(`تم حفظ التقرير: ${target.fsPath}`);
  } catch (err) {
    vscode.window.showErrorMessage(`تعذّر تصدير CSV: ${err.message}`);
  }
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
  const bridgeUri = webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, "vscode-bridge.js")));
  const appUri = webview.asWebviewUri(vscode.Uri.file(path.join(staticDir, "app.js")));
  const nonce = makeNonce();
  const theme = getThemeKindString();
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
  )};window.__INITIAL_VIEW__=${JSON.stringify(initViewSafe)};</script>`;

  return rawHtml
    .replace(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<meta name="viewport" content="width=device-width, initial-scale=1">\n  <meta http-equiv="Content-Security-Policy" content="${csp}">`
    )
    .replace('<link rel="stylesheet" href="/styles.css">', `<link rel="stylesheet" href="${stylesUri}">`)
    .replace(
      '<script src="/app.js"></script>',
      `${bootScript}\n  <script nonce="${nonce}" src="${bridgeUri}"></script>\n  <script nonce="${nonce}" src="${appUri}"></script>`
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

  dashboardPanel = vscode.window.createWebviewPanel(
    "aiUsesReport.dashboard",
    "AiUsesReport — تقرير استهلاك التوكنز",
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

  dashboardPanel.webview.onDidReceiveMessage(async (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "fetchStats") {
      try {
        const days = Math.max(1, Math.min(365, Number(msg.days || 7)));
        const provider = ["all", "antigravity", "codex"].includes(msg.provider) ? msg.provider : "all";
        const data = await fetchStatsData(context, days, provider);
        dashboardPanel?.webview.postMessage({ type: "apiResponse", id: msg.id, ok: true, data });
        if (provider === "all") {
          lastSummary = {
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
          updateStatusBar(lastSummary, null);
          if (sidebarProvider) sidebarProvider.postSummary(lastSummary, null);
        }
      } catch (err) {
        dashboardPanel?.webview.postMessage({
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
        dashboardPanel?.webview.postMessage({ type: "apiResponse", id: msg.id, ok: true, data });
      } catch (err) {
        dashboardPanel?.webview.postMessage({
          type: "apiResponse",
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === "exportCsv") {
      await handleExportCsv(context, msg.days, msg.provider);
      return;
    }

    if (msg.type === "copyText" && typeof msg.text === "string") {
      await vscode.env.clipboard.writeText(msg.text);
      dashboardPanel?.webview.postMessage({ type: "apiResponse", id: msg.id, ok: true, data: { copied: true } });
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
  .big { font-size: 20px; font-weight: 700; margin-top: 2px; display: block; text-align: right; }
  .row { display: flex; justify-content: space-between; gap: 8px; font-size: 11.5px; margin-top: 4px; }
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
        if (lastSummary) this.postSummary(lastSummary, null);
        else refreshSummary(this.context, true);
      }
    });
  }

  postSummary(summary, errorMsg) {
    if (!this.view) return;
    this.view.webview.postMessage({ type: "summary", summary, error: errorMsg });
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
      }
    })
  );

  scheduleAutoRefresh(context);
  refreshSummary(context, true);
}

function deactivate() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

module.exports = { activate, deactivate };
