"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { setImmediate: settle } = require("node:timers/promises");

const read = (name) => readFileSync(path.join(__dirname, "..", name), "utf8");
const html = read("static/index.html");
const i18n = read("static/i18n.js");
const app = read("static/app.js");

// Run the shipped script against just the DOM events and elements used by the dashboard.
function element(dataset = {}) {
  const events = {};
  const classes = new Set();
  return {
    dataset,
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { this[k] = v; },
    getAttribute(k) { return this[k]; },
    removeAttribute(k) { delete this[k]; },
    addEventListener(type, fn) { events[type] = fn; },
    emit(type, args = {}) { return events[type]({ target: this, ...args }); },
    click() { return this.emit("click"); },
    change(value, type = "change") { this.value = value; return this.emit(type); },
    querySelectorAll() { return []; },
  };
}

function dashboard(initialView = "usage") {
  const ids = Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const tabs = (key) => Object.fromEntries([...html.matchAll(new RegExp('data-' + key + '="([^"]+)"', "g"))]
    .map(([, val]) => [val, element({ [key]: val })]));
  const periods = tabs("period"), categories = tabs("cat"), providerChips = tabs("provider");
  const selectors = {
    ".tab": Object.values(periods),
    ".inv-tab": Object.values(categories),
    ".prov-chip": Object.values(providerChips),
  };
  const pending = [], copied = [];
  const window = {
    __INITIAL_VIEW__: initialView,
    __AIUSES_COPY__: async (text) => copied.push(text),
  };
  const document = {
    documentElement: element(),
    getElementById: (id) => ids[id],
    querySelectorAll: (selector) => selectors[selector] || [],
  };
  const context = {
    document, window, URLSearchParams, setTimeout() {}, clearInterval() {},
    setInterval(fn) { window.tick = fn; return 1; },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    fetch: (url) => new Promise((resolve, reject) => {
      pending.push({ url, reject, reply: (data) => resolve({ ok: true, json: async () => data }) });
    }),
  };
  vm.runInNewContext(i18n + "\n" + app, context);
  return { ids, periods, categories, providerChips, pending, copied, window, document };
}

function stats(provider = "all", days = 7, values = {}, sessions = []) {
  const row = {
    total_all: 401, fresh_io: 199, active_hours: 1, active_days: 1, calls: 2,
    sessions: sessions.length, cache_hit_pct: 20, reas_pct: 0, cost_usd: 2, savings_usd: 1,
    unpriced_calls: 0, ...values,
  };
  const keys = (data) => ({ today: data, yesterday: data, week: data, window: data });
  return {
    window_days: days, provider_filter: provider, today: "2026-12-28", yesterday: "2026-12-27",
    window_start: "2026-11-29", week_start: "2026-12-22", rate_sources: ["bundled", "custom"],
    periods: keys(row), daily: [], hourly: {}, sessions: keys(sessions),
    models: keys([{ ...row, model: "foo", provider }]),
    sources: keys([{ ...row, source: "codex-sessions" }]),
  };
}

test("older responses cannot overwrite a newer provider, period, loading indicator or export", async () => {
  const { ids, periods, pending } = dashboard();
  ids.providerSelect.change("codex");
  periods.month.click();
  pending[1].reject(new Error("obsolete"));
  await settle();
  assert.equal(ids.refreshBtn.disabled, true);
  assert.equal(ids.csvLink.href, undefined);
  assert.equal(ids.errorBanner.classList.contains("hidden"), true);
  pending[2].reply(stats("codex", 30, { total_all: 997 }));
  await settle();
  pending[0].reply(stats());
  await settle();
  assert.equal(ids.heroValue.textContent, "997");
  assert.equal(ids.refreshBtn.disabled, false);
  assert.equal(ids.csvLink.href, "/api/export.csv?days=30&provider=codex&period=month");
});

test("failed changes leave no stale data or actions and retry uses the selected filter", async () => {
  const { ids, pending } = dashboard();
  pending[0].reply(stats());
  await settle();
  ids.providerSelect.change("codex");
  assert.equal(ids.usageView.classList.contains("hidden"), true);
  pending[1].reply(stats("antigravity"));
  await settle();
  assert.equal(ids.copyBtn.disabled, true);
  assert.equal(ids.csvLink.href, undefined);
  assert.equal(ids.errorBanner.classList.contains("hidden"), false);
  ids.retryBtn.click();
  assert.match(pending[2].url, /provider=codex/);
  pending[2].reply(stats("codex"));
  await settle();
  assert.equal(ids.errorBanner.classList.contains("hidden"), true);
  assert.equal(ids.copyBtn.disabled, false);
});

test("cached day selections update the CSV period and the extension passes that period to the host", async () => {
  const { ids, pending, periods } = dashboard();
  const document = element(), messages = [];
  vm.runInNewContext(read("extension/media/vscode-bridge.js"), {
    document, window: element(), URL, acquireVsCodeApi: () => ({ postMessage: (m) => messages.push(m) }),
  });
  const exportClick = () => document.emit("click", { target: { closest: () => ids.csvLink }, preventDefault() {} });
  exportClick();
  assert.equal(messages.length, 0);
  pending[0].reply(stats());
  await settle();
  for (const period of ["today", "yesterday", "week"]) {
    periods[period].click();
    exportClick();
    assert.deepEqual({ ...messages.at(-1) }, { type: "exportCsv", days: 7, provider: "all", period });
  }
  assert.equal(pending.length, 1);
});

test("copy uses the selected long period, provider and fresh tokens and reports partial prices", async () => {
  const { ids, periods, pending, copied } = dashboard();
  ids.providerSelect.change("codex");
  periods.quarter.click();
  pending.at(-1).reply(stats("codex", 90, { unpriced_calls: 1 }));
  await settle();
  ids.modeFresh.click();
  await ids.copyBtn.click();
  assert.match(copied[0], /90 يوم.*Codex.*جديد/);
  assert.match(copied[0], /199 توكن/);
  assert.doesNotMatch(copied[0], /401|آخر 7 أيام/);
  assert.match(copied[0], /جزئي.*جزئي/);
  assert.match(copied[0], /1 طلب غير مسعّر/);
  assert.match(ids.warnBanner.textContent, /ملف الأسعار المحلي/);
  assert.match(ids.kpiCost.textContent, /جزئي/);
  assert.match(ids.kpiCacheSub.textContent, /جزئي/);
});

test("missing prices do not show as zero in the ledger, tables, sources or copied text", async () => {
  const { ids, pending, copied } = dashboard();
  const prices = { calls: 2, unpriced_calls: 2, cost_usd: null, savings_usd: null };
  pending[0].reply(stats("all", 7, prices, [session("one", prices)]));
  await settle();
  await ids.copyBtn.click();
  const outputs = [ids.kpiCost.textContent, ids.kpiCacheSub.textContent, ids.modelsBody.innerHTML,
    ids.sessionsBody.innerHTML, ids.sourcesList.innerHTML, copied[0]];
  for (const text of outputs) {
    assert.match(text, /غير مسعّر/);
    assert.doesNotMatch(text, /\$0\.00/);
  }
});

function session(id, values = {}) {
  return { session: id, session_full: id, days: ["2026-12-28"], models: ["m"], source: "codex-sessions",
    calls: 1, cache_hit_pct: 10, total_all: 101, fresh_io: 1, ...values };
}

test("search and fresh-token ranking include sessions beyond the first 50", async () => {
  const { ids, pending } = dashboard();
  const sessions = Array.from({ length: 50 }, (_, i) => session("s" + i));
  sessions.push(session("leader", { total_all: 99, fresh_io: 99 }));
  pending[0].reply(stats("all", 7, {}, sessions));
  await settle();
  assert.match(ids.sessionsSub.textContent, /50 من 51/);
  assert.doesNotMatch(ids.sessionsBody.innerHTML, /leader/);
  ids.moreSessions.click();
  assert.match(ids.sessionsSub.textContent, /51 من 51/);
  ids.sessionSearch.change("leader", "input");
  assert.match(ids.sessionsSub.textContent, /1 من 1.*51/);
  assert.match(ids.sessionsBody.innerHTML, /leader/);
  ids.sessionSearch.change("", "input");
  ids.modeFresh.click();
  assert.match(ids.sessionsBody.innerHTML.split("</tr>")[0], /leader/);
});

test("inventory separates manifests, failed attempts and installed models, keeping view-specific warnings", async () => {
  const { ids, pending, categories, window } = dashboard("models");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].url, "/api/models");
  const model = (id, category, status, on_disk = false) => ({ id, category, status, on_disk, tool: "local" });
  pending[0].reply({
    summary: { local_count: 2, local_on_disk: 1, manifest_only_count: 1, local_disk_label: "5 GB", used_count: 1, failed_count: 1 },
    available_tools: ["local"], warnings: ["inventory warning"],
    items: [model("diskModel", "local", "on_disk", true), model("manifest", "local", "manifest_only"),
      model("failedModel", "used", "used_err"), model("usedModel", "used", "used")],
  });
  await settle();
  assert.equal(ids.invLocalCount.textContent, "1");
  assert.equal(ids.invUsedCount.textContent, "1");
  for (const [cat, id] of Object.entries({ local: "diskModel", missing: "manifest", failed: "failedModel", used: "usedModel" })) {
    categories[cat].click();
    assert.match(ids.invBody.innerHTML, new RegExp(id));
    assert.equal(ids.invBody.innerHTML.match(/<tr>/g).length, 1);
  }
  ids.autoRefresh.change("30");
  window.tick();
  assert.equal(pending.length, 1);
  ids.viewUsageBtn.click();
  ids.viewModelsBtn.click();
  pending[1].reject(new Error("ignored"));
  await settle();
  assert.equal(ids.warnBanner.textContent, "inventory warning");
  assert.equal(ids.errorBanner.classList.contains("hidden"), true);
});

test("bilingual AR/EN toggle switches dir, lang, labels, and printable HTML export", async () => {
  const { ids, pending, window, document } = dashboard();
  const exported = [];
  window.__AIUSES_EXPORT_HTML__ = async (content, filename) => exported.push({ content, filename });
  const data = stats("all", 7, { total_all: 500, fresh_io: 250 });
  data.burn_rate = {
    last_5h: { calls: 1, total_all: 120, fresh_io: 60, rate_per_hour_total: 24, rate_per_hour_fresh: 12, cost_usd: 0.25, unpriced_calls: 0 },
    last_24h: { calls: 2, total_all: 500, fresh_io: 250, rate_per_hour_total: 20.8, rate_per_hour_fresh: 10.4, cost_usd: 0.9, unpriced_calls: 0 },
  };
  data.previous_periods = { week: { total_all: 400, fresh_io: 200 } };
  data.projects = { today: [], yesterday: [], week: [{ project: "demo-app", providers: ["claude"], calls: 2, sessions: 1, total_all: 500, fresh_io: 250, cost_usd: 0.9, unpriced_calls: 0 }], window: [] };
  pending[0].reply(data);
  await settle();
  assert.equal(document.documentElement.lang, "ar");
  assert.equal(document.documentElement.dir, "rtl");
  assert.match(ids.burnPaceDelta.textContent, /\+25\.0%/);
  assert.match(ids.projectsBody.innerHTML, /demo-app/);

  ids.langBtn.click();
  assert.equal(document.documentElement.lang, "en");
  assert.equal(document.documentElement.dir, "ltr");
  assert.equal(ids.langBtn.textContent, "ع");
  assert.equal(ids.themeBtn.textContent, "Dark mode");

  await ids.htmlReportBtn.click();
  assert.equal(exported.length, 1);
  assert.match(exported[0].filename, /-en\.html$/);
  assert.match(exported[0].content, /<html lang="en" dir="ltr">/);
  assert.match(exported[0].content, /demo-app/);
});

test("main provider bar displays and filters Antigravity, Codex, Claude Code, and DeepSeek", async () => {
  const { ids, providerChips, pending } = dashboard();
  assert.deepEqual(Object.keys(providerChips), ["all", "antigravity", "codex", "claude", "deepseek"]);
  const data = stats("all", 7, { total_all: 1000, fresh_io: 500 });
  data.models.week = [
    { provider: "antigravity", model: "g", calls: 1, uncached: 100, cached: 0, output: 0, reasoning: 0, total_all: 400, fresh_io: 200, cache_hit_pct: 0, priced: true, cost_usd: 1, unpriced_calls: 0 },
    { provider: "codex", model: "c", calls: 1, uncached: 100, cached: 0, output: 0, reasoning: 0, total_all: 300, fresh_io: 150, cache_hit_pct: 0, priced: true, cost_usd: 1, unpriced_calls: 0 },
    { provider: "claude", model: "l", calls: 1, uncached: 100, cached: 0, output: 0, reasoning: 0, total_all: 200, fresh_io: 100, cache_hit_pct: 0, priced: true, cost_usd: 1, unpriced_calls: 0 },
    { provider: "deepseek", model: "d", calls: 1, uncached: 100, cached: 0, output: 0, reasoning: 0, total_all: 100, fresh_io: 50, cache_hit_pct: 0, priced: true, cost_usd: 1, unpriced_calls: 0 },
  ];
  pending[0].reply(data);
  await settle();
  assert.equal(ids.pvAllVal.textContent, "1.0K");
  assert.equal(ids.pvAgVal.textContent, "400");
  assert.equal(ids.pvCxVal.textContent, "300");
  assert.equal(ids.pvClVal.textContent, "200");
  assert.equal(ids.pvDsVal.textContent, "100");
  providerChips.deepseek.click();
  assert.equal(ids.providerSelect.value, "deepseek");
  assert.match(pending[1].url, /provider=deepseek/);
});

test("detailed accounting breakdown, cache_write, table totals, and methodology render correctly", async () => {
  const { ids, pending, copied, window } = dashboard();
  const exported = [];
  window.__AIUSES_EXPORT_HTML__ = async (content, filename) => exported.push({ content, filename });
  const data = stats("all", 7, {
    uncached: 100, cache_write: 50, cached: 400, output: 80, reasoning: 20,
    total_all: 630, fresh_io: 230, cache_hit_pct: 72.7, reas_pct: 25.0,
  }, [session("s1", { calls: 2, total_all: 630, fresh_io: 230, cache_hit_pct: 72.7 })]);
  pending[0].reply(data);
  await settle();

  assert.match(ids.acctFormula.innerHTML, /100 \+ 50 \+ 400 \+ 80 = 630/);
  assert.match(ids.acctFormula.innerHTML, /100 \+ 50 \+ 80 = 230/);
  assert.match(ids.acctGrid.innerHTML, /غير مكرّر/);
  assert.match(ids.outputBreakdown.innerHTML, /50/);
  assert.match(ids.modelsFoot.innerHTML, /630/);
  assert.match(ids.modelsFoot.innerHTML, /230/);
  assert.match(ids.sessionsFoot.innerHTML, /630/);

  await ids.copyBtn.click();
  assert.match(copied[0], /50/);
  assert.match(copied[0], /630/);

  await ids.htmlReportBtn.click();
  assert.match(exported[0].content, /100 \+ 50 \+ 400 \+ 80 = 630/);
  assert.match(exported[0].content, /منهجية الاحتساب/);
  assert.match(exported[0].content, /<td>Codex<\/td>/);
  assert.match(exported[0].content, /s1/);
});
