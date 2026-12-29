"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const extension = path.join(__dirname, "..", "extension");
const source = (name) => fs.readFileSync(path.join(extension, name), "utf8");
const unpriced = { calls: 2, unpriced_calls: 2, cost_usd: null, cache_hit_pct: 0 };
const partial = { calls: 4, unpriced_calls: 2, cost_usd: 1.25, cache_hit_pct: 30 };
const summary = {
  generated_at: "2026-12-28 10:00",
  warnings: ["<missing>"],
  periods: { today: unpriced, yesterday: partial, week: partial },
};

// Exercise a real worker with synthetic scanners. No editor, user logs or installed Python needed.
function loadHost(t, { python = false, schedule = setTimeout } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-uses-ide-"));
  const mod = { exports: {} };
  t.after(async () => {
    await mod.exports.deactivate?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lib = path.join(dir, "lib");
  fs.mkdirSync(lib);
  fs.writeFileSync(path.join(lib, "scan-worker.js"), source("lib/scan-worker.js"));
  fs.writeFileSync(path.join(lib, "inventory.js"),
    "exports.collectDeviceModels = () => require('node:worker_threads').threadId;");
  fs.writeFileSync(path.join(lib, "scanner.js"), `
    const { threadId } = require("node:worker_threads");
    let counter = 0;
    exports.collectSummary = () => (${JSON.stringify(summary)});
    exports.collectReport = ({days}) => {
      if (days === 12) process.exit(12);
      if (days === 13) throw new Error("bad scan");
      const data = exports.collectSummary();
      data.periods.today = data.periods.week;
      return { ...data, models: { week: [] }, threadId, count: ++counter };
    };
    exports.exportCsvBuffer = options => Buffer.from(JSON.stringify(options));
  `);

  const commands = {};
  const bar = { show() {} };
  const config = { statusBarMetric: "cost", pythonPath: "python", refreshIntervalSeconds: 0 };
  const replies = new Map();
  const files = [];
  const bridge = { execFile(_cmd, args, options, done) {
    done(null, options.encoding === "buffer" ? Buffer.from(JSON.stringify(args)) : JSON.stringify(summary));
  } };
  const webview = {
    asWebviewUri: (uri) => uri,
    onDidReceiveMessage(fn) { this.send = fn; },
    postMessage(msg) { if (msg.type === "apiResponse") replies.set(msg.id, msg); },
  };
  const vscode = {
    MarkdownString: class {
      constructor(value) { this.value = value; }
      appendText(value) { this.value += value; }
    },
    StatusBarAlignment: {}, ColorThemeKind: {}, ViewColumn: {},
    Uri: { file: (file) => file },
    commands: { registerCommand(name, fn) { commands[name] = fn; } },
    workspace: {
      getConfiguration: () => ({ get: (key) => config[key] }),
      onDidChangeConfiguration() {},
      fs: { writeFile(target, bytes) { files.push({ target, content: JSON.parse(Buffer.from(bytes)) }); } },
    },
    window: {
      createStatusBarItem: () => bar,
      createWebviewPanel: () => ({ webview, onDidDispose() {} }),
      registerWebviewViewProvider() {}, onDidChangeActiveColorTheme() {}, activeColorTheme: {},
      showSaveDialog: ({ defaultUri }) => defaultUri,
      showInformationMessage() {},
      showErrorMessage: assert.fail,
    },
  };
  const mocks = { vscode, child_process: bridge, "./lib/scanner": { hasNativeSqlite: () => !python } };
  vm.runInNewContext(source("extension.js"), {
    module: mod, __dirname: dir, require: (id) => mocks[id] || require(id),
    setTimeout: schedule, clearTimeout, process,
  });
  mod.exports.activate({ extensionPath: extension, subscriptions: [] });
  commands["aiUsesReport.openDashboard"]();
  let seq = 0;
  return {
    bar, files, commands, deactivate: mod.exports.deactivate,
    async send(type, fields = {}) {
      const id = ++seq;
      await webview.send({ type, id, ...fields });
      return replies.get(id);
    },
  };
}

test("the host shares identical scans, preserves worker state and recovers from failures", async (t) => {
  const { send } = loadHost(t);
  const stats = (days) => send("fetchStats", { days });
  const [a, b, models] = await Promise.all([stats(7), stats(7), send("fetchModels")]);
  assert.ok(a.data.threadId > 0);
  assert.equal(a.data.threadId, models.data);
  assert.equal(a.data.count, b.data.count);
  assert.equal((await stats(13)).error, "bad scan");
  assert.equal((await stats(30)).data.count, 2);
  const failed = await Promise.all([stats(12), stats(14)]);
  assert.ok(failed.every((reply) => !reply.ok && reply.error.includes("12")));
  assert.notEqual((await stats(7)).data.threadId, a.data.threadId);
});

test("deactivation settles pending work without posting to a disposed panel", async (t) => {
  const { send, deactivate } = loadHost(t);
  const pending = send("fetchModels");
  await deactivate();
  assert.equal(await pending, undefined);
});

test("a timeout rejects outstanding work and the next scan starts a new worker", async (t) => {
  let timeout;
  const { send } = loadHost(t, { schedule: (fn) => { timeout = fn; } });
  const pending = send("fetchModels");
  timeout();
  assert.match((await pending).error, /انتهت مهلة/);
  assert.ok((await send("fetchModels")).ok);
});

test("the status bar and sidebar distinguish missing and partial prices and surface warnings", async (t) => {
  const { bar, commands, send } = loadHost(t);
  await commands["aiUsesReport.refresh"]();
  assert.match(bar.text, /\$\(warning\).*غير متاحة/);
  assert.match(bar.tooltip.value, /<missing>/);
  assert.match(bar.tooltip.value, /\$1\.25 \(جزئية\)/);
  await send("fetchStats", { provider: "all" });
  assert.match(bar.text, /\$\(warning\).*\$1\.25 \(جزئية\)/);

  let receive;
  const box = { addEventListener() {} };
  vm.runInNewContext(source("media/sidebar.js"), {
    acquireVsCodeApi: () => ({ postMessage() {} }),
    window: { addEventListener(_type, fn) { receive = fn; } },
    document: { getElementById: () => box },
  });
  receive({ data: { type: "summary", summary } });
  assert.match(box.innerHTML, /&lt;missing&gt;/);
  assert.match(box.innerHTML, /غير متاحة/);
  assert.match(box.innerHTML, /جزئية/);
  assert.doesNotMatch(box.innerHTML, /\$0\.00/);
});

test("sidebar supports English mode, 5h burn rate, agent split, and projects", async (t) => {
  const { bar, commands } = loadHost(t);
  assert.ok(bar);
  assert.ok(commands);
  let receive;
  const el = () => ({ addEventListener() {}, textContent: "", innerHTML: "" });
  const box = el();
  const root = { lang: "ar", dir: "rtl" };
  vm.runInNewContext(source("media/sidebar.js"), {
    acquireVsCodeApi: () => ({ postMessage() {} }),
    window: { addEventListener(_type, fn) { receive = fn; } },
    document: { documentElement: root, getElementById: (id) => (id === "content" ? box : el()) },
  });
  receive({
    data: {
      type: "summary",
      lang: "en",
      summary: {
        ...summary,
        today: "2026-12-28",
        scan_ms: 42,
        burn_rate: { last_5h: { total_all: 1500, rate_per_hour_total: 300 } },
        providers_week: { claude: { total_all: 1000 }, codex: { total_all: 500 }, deepseek: { total_all: 250 } },
        top_models_week: [{ model: "claude-sonnet-4-6", total_all: 1000 }],
        top_projects_week: [{ project: "my-repo", total_all: 1500 }],
      },
    },
  });
  assert.equal(root.lang, "en");
  assert.equal(root.dir, "ltr");
  assert.match(box.innerHTML, /Last 5 hours/);
  assert.match(box.innerHTML, /Claude Code/);
  assert.match(box.innerHTML, /DeepSeek/);
  assert.match(box.innerHTML, /Antigravity/);
  assert.match(box.innerHTML, /my-repo/);
  assert.match(box.innerHTML, /Unavailable/);
});

for (const python of [false, true]) {
  test(`CSV forwards the selected period and preserves custom day counts (${python ? "Python" : "Node"})`, async (t) => {
    const { send, files } = loadHost(t, { python });
    await send("exportCsv", { days: 7, provider: "codex", period: "yesterday" });
    await send("exportCsv", { days: 14, provider: "all", period: "invalid" });
    assert.match(files[0].target, /codex-yesterday\.csv$/);
    assert.match(files[1].target, /all-14d\.csv$/);
    if (python) {
      assert.deepEqual(files[0].content.slice(-2), ["--period", "yesterday"]);
      assert.ok(!files[1].content.includes("--period"));
    } else {
      assert.equal(files[0].content.period, "yesterday");
      assert.equal(files[1].content.period, undefined);
      assert.equal(files[1].content.days, 14);
    }
  });
}
