(() => {
  "use strict";

  const PERIOD_TO_DAYS = {
    today: 7,
    yesterday: 7,
    week: 7,
    month: 30,
    quarter: 90,
  };

  const PERIOD_TO_KEY = {
    today: "today",
    yesterday: "yesterday",
    week: "week",
    month: "window",
    quarter: "window",
  };
  const SESSION_PAGE = 50;

  const state = {
    lang: "ar",
    view: "usage", // 'usage' | 'models'
    period: "week",
    provider: "all",
    mode: "total", // 'total' | 'fresh'
    sortBy: "share",
    sortDir: "desc",
    search: "",
    sessionLimit: SESSION_PAGE,
    autoTimer: null,
    data: null,
    requestId: 0,
    loading: false,
    invData: null,
    invCat: "all",
    invTool: "all",
    invSearch: "",
  };

  const $ = (id) => document.getElementById(id);

  function t() {
    const dict = window.AIUSES_I18N;
    return (dict && (dict[state.lang] || dict.ar)) || {};
  }

  function cv(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#64748b";
  }

  function fmtTok(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 100e6 ? 1 : 2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(n >= 100e3 ? 0 : 1) + "K";
    return String(Math.round(n || 0));
  }

  function fmtInt(n) {
    return Math.round(n || 0).toLocaleString("en-US");
  }

  function estimate(row, field = "cost_usd") {
    const L = t();
    if (!row || !row.calls) return "—";
    if (row.priced === false || row.unpriced_calls >= row.calls || !Number.isFinite(row[field])) {
      return L.unpriced || "غير مسعّر";
    }
    return "$" + row[field].toFixed(2) + (row.unpriced_calls > 0 ? (L.partialSuffix || " (جزئي)") : "");
  }

  function pricingNote(d) {
    const L = t();
    const map = L.rateSources || {};
    const sources = (d.rate_sources || []).map((id) => map[id]).filter(Boolean);
    return sources.length ? L.rateNote(sources.join(state.lang === "ar" ? "، " : ", ")) : L.noRates;
  }

  function providerLabel(pv) {
    const L = t();
    if (pv === "antigravity") return "Antigravity";
    if (pv === "codex") return "Codex";
    if (pv === "claude") return "Claude Code";
    if (pv === "deepseek") return "DeepSeek";
    return L.providerAll || "All";
  }

  function providerBadge(pv) {
    if (pv === "antigravity") return `<span class="prov-badge prov-ag">Antigravity</span>`;
    if (pv === "claude") return `<span class="prov-badge prov-cl">Claude Code</span>`;
    if (pv === "deepseek") return `<span class="prov-badge prov-ds">DeepSeek</span>`;
    return `<span class="prov-badge prov-cx">Codex</span>`;
  }

  function providerColor(pv) {
    if (pv === "antigravity") return "var(--ag)";
    if (pv === "claude") return "var(--cl)";
    if (pv === "deepseek") return "var(--ds)";
    return "var(--cx)";
  }

  function srcLabel(source) {
    const L = t();
    return (L.src && L.src[source]) || source;
  }

  function metricName() {
    const L = t();
    return state.mode === "total" ? L.modeTotal : L.modeFreshLong;
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function periodTitle() {
    const d = state.data;
    const L = t();
    if (!d) return "";
    if (state.period === "today") return L.periodTodayFmt(d.today);
    if (state.period === "yesterday") return L.periodYestFmt(d.yesterday);
    if (state.period === "week") return L.periodWeekFmt(d.week_start, d.today);
    return L.periodWinFmt(d.window_days, d.window_start, d.today);
  }

  function safeGetStorage(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeSetStorage(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Sandboxed webview without localStorage
    }
  }

  function updateThemeButton() {
    const L = t();
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const btn = $("themeBtn");
    if (btn) btn.textContent = isDark ? L.themeLight : L.themeDark;
  }

  function applyStaticI18n() {
    const L = t();
    document.documentElement.setAttribute("lang", state.lang);
    document.documentElement.setAttribute("dir", state.lang === "ar" ? "rtl" : "ltr");
    if (L.pageTitle) document.title = L.pageTitle;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n;
      if (L[key] !== undefined) el.textContent = L[key];
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const key = el.dataset.i18nPlaceholder;
      if (L[key] !== undefined) el.setAttribute("placeholder", L[key]);
    });
    document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
      const key = el.dataset.i18nAria;
      if (L[key] !== undefined) el.setAttribute("aria-label", L[key]);
    });
    document.querySelectorAll("[data-i18n-title]").forEach((el) => {
      const key = el.dataset.i18nTitle;
      if (L[key] !== undefined) el.setAttribute("title", L[key]);
    });
    const langBtn = $("langBtn");
    if (langBtn) {
      langBtn.textContent = L.langToggle || (state.lang === "ar" ? "EN" : "ع");
      langBtn.setAttribute("title", L.langToggleTitle || "");
    }
    updateThemeButton();
  }

  function initLang() {
    const init = window.__INITIAL_LANG__ || safeGetStorage("aiuses_lang") || "ar";
    state.lang = init === "en" ? "en" : "ar";
    applyStaticI18n();
  }

  function setLang(lang, persist = true) {
    state.lang = lang === "en" ? "en" : "ar";
    if (persist) safeSetStorage("aiuses_lang", state.lang);
    applyStaticI18n();
    if (state.invData) updateToolOptions(state.invData.available_tools || []);
    renderAll();
  }

  function initTheme() {
    if (window.__VSCODE_THEME__) {
      const dark = window.__VSCODE_THEME__ === "dark";
      document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
      updateThemeButton();
      return;
    }
    const saved = safeGetStorage("aiuses_theme");
    const dark = saved ? saved === "dark" : false;
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    updateThemeButton();
  }

  function toggleTheme() {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const next = isDark ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    safeSetStorage("aiuses_theme", next);
    updateThemeButton();
    renderAll();
  }

  function showTT(ev, html) {
    const tt = $("tooltip");
    tt.innerHTML = html;
    tt.classList.add("show");
    const r = tt.getBoundingClientRect();
    let x = ev.clientX - r.width / 2;
    let y = ev.clientY - r.height - 12;
    if (x < 8) x = 8;
    if (x + r.width > window.innerWidth - 8) x = window.innerWidth - r.width - 8;
    if (y < 8) y = ev.clientY + 14;
    tt.style.left = x + "px";
    tt.style.top = y + "px";
  }

  function hideTT() {
    $("tooltip").classList.remove("show");
  }

  function setLoading(loading) {
    state.loading = loading;
    $("refreshBtn").classList.toggle("is-loading", loading);
    $("refreshBtn").disabled = loading;
    const ready = !loading && state.view === "usage" && !!state.data;
    $("copyBtn").disabled = !ready;
    if ($("htmlReportBtn")) $("htmlReportBtn").disabled = !ready;
    const link = $("csvLink");
    link.setAttribute("aria-disabled", String(!ready));
    if (ready) {
      const params = new URLSearchParams({
        days: state.data.window_days, provider: state.data.provider_filter, period: state.period,
      });
      link.href = `/api/export.csv?${params}`;
    } else {
      link.removeAttribute("href");
    }
  }

  async function loadView(force = false) {
    const L = t();
    const id = ++state.requestId;
    const { view, provider, period } = state;
    const usage = view === "usage";
    const days = PERIOD_TO_DAYS[period];
    if (usage && (state.data?.window_days !== days || state.data?.provider_filter !== provider)) {
      state.data = null;
    }
    const cached = usage ? state.data : state.invData;
    $("usageView").classList.toggle("hidden", !usage || !cached);
    $("modelsView").classList.toggle("hidden", usage || !cached);
    $("errorBanner").classList.add("hidden");
    $("warnBanner").classList.add("hidden");
    hideTT();
    try {
      if (force || !cached) {
        setLoading(true);
        $("statusLine").textContent = usage ? L.scanningLogs : L.scanningModels;
        const url = usage ? `/api/stats?days=${days}&provider=${encodeURIComponent(provider)}` : "/api/models";
        const res = await fetch(url, { cache: "no-store", signal: window.AbortSignal?.timeout?.(46000) });
        if (id !== state.requestId) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (id !== state.requestId) return;
        if (json.error) throw new Error(json.error);
        if (usage) {
          if (json.window_days !== days || json.provider_filter !== provider) {
            throw new Error(L.errMismatch);
          }
          state.data = json;
        } else {
          state.invData = json;
          updateToolOptions(json.available_tools || []);
        }
      }
      renderAll();
      $(usage ? "usageView" : "modelsView").classList.remove("hidden");
    } catch (err) {
      if (id !== state.requestId) return;
      if (usage) state.data = null;
      else state.invData = null;
      $(usage ? "usageView" : "modelsView").classList.add("hidden");
      $("warnBanner").classList.add("hidden");
      const reason = err.name === "TimeoutError" ? L.errTimeout : err.message;
      $("errorText").textContent = L.errPrefix(usage, reason);
      $("errorBanner").classList.remove("hidden");
      $("statusLine").textContent = L.refreshFailed;
    } finally {
      if (id === state.requestId) setLoading(false);
    }
  }

  function renderWarnings(d, period) {
    const L = t();
    const warnings = [...new Set(d.warnings || [])];
    if (period?.unpriced_calls) {
      warnings.unshift(L.warnUnpriced(pricingNote(d), fmtInt(period.unpriced_calls), period.unpriced_calls === period.calls));
    }
    $("warnBanner").textContent = warnings.join("\n");
    $("warnBanner").classList.toggle("hidden", !warnings.length);
  }

  function renderStatus() {
    const d = state.data;
    const L = t();
    $("statusLine").innerHTML = L.lastScan(escapeHtml(d.generated_at), escapeHtml(d.tz_label), d.scan_ms);
    renderWarnings(d, d.periods[PERIOD_TO_KEY[state.period]]);
    $("rateSources").textContent = pricingNote(d);

    $("sourcesHealth").innerHTML = (d.sources_status || [])
      .map(
        (s) =>
          `<span><span class="src-dot ${s.available ? "" : "off"}"></span><bdi>${escapeHtml(srcLabel(s.label))}</bdi> (<span class="num">${s.files}</span>)</span>`
      )
      .join("");
  }

  function renderProviderBar() {
    document.querySelectorAll(".prov-chip").forEach((btn) => {
      const active = btn.dataset.provider === state.provider;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    if (!$("pvAllVal") || !state.data) return;
    const d = state.data;
    const pKey = PERIOD_TO_KEY[state.period];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const sums = { antigravity: 0, codex: 0, claude: 0, deepseek: 0 };
    for (const m of d.models[pKey] || []) {
      if (Object.prototype.hasOwnProperty.call(sums, m.provider)) {
        sums[m.provider] += m[k] || 0;
      }
    }
    const allTotal = d.periods[pKey]?.[k] || 0;
    const filtered = d.provider_filter !== "all";
    $("pvAllVal").textContent = filtered ? "—" : fmtTok(allTotal);
    $("pvAgVal").textContent = filtered && d.provider_filter !== "antigravity" ? "—" : fmtTok(sums.antigravity);
    $("pvCxVal").textContent = filtered && d.provider_filter !== "codex" ? "—" : fmtTok(sums.codex);
    $("pvClVal").textContent = filtered && d.provider_filter !== "claude" ? "—" : fmtTok(sums.claude);
    $("pvDsVal").textContent = filtered && d.provider_filter !== "deepseek" ? "—" : fmtTok(sums.deepseek);
  }

  function renderLedger() {
    const d = state.data;
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const p = d.periods[pKey];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    $("heroLabel").textContent = `${periodTitle()} — ${metricName()}`;
    $("heroValue").textContent = fmtTok(p[k]);
    $("heroUnit").textContent = L.unitToken;

    const deltaEl = $("heroDelta");
    if (state.period === "today" && d.periods.yesterday[k] > 0) {
      const pct = ((d.periods.today[k] - d.periods.yesterday[k]) / d.periods.yesterday[k]) * 100;
      deltaEl.textContent = L.deltaYest(pct);
      deltaEl.className = `delta num ${pct > 0 ? "up" : ""}`;
      deltaEl.classList.remove("hidden");
    } else if (state.period === "week" && d.previous_periods?.week?.[k] > 0) {
      const prev = d.previous_periods.week[k];
      const pct = ((d.periods.week[k] - prev) / prev) * 100;
      deltaEl.textContent = L.deltaPrevWeek(pct);
      deltaEl.className = `delta num ${pct > 0 ? "up" : ""}`;
      deltaEl.classList.remove("hidden");
    } else {
      deltaEl.classList.add("hidden");
    }

    const rateHr = p[k] / Math.max(1, p.active_hours);
    const divisor = state.period === "week" ? 7 : state.period === "month" ? 30 : state.period === "quarter" ? 90 : 1;
    $("heroMeta").innerHTML = divisor > 1
      ? L.heroMetaMulti(fmtInt(p.calls), fmtInt(p.sessions), fmtTok(p[k] / divisor), p.active_days)
      : L.heroMetaSingle(fmtInt(p.calls), fmtInt(p.sessions), fmtTok(rateHr), p.active_hours);

    const tDay = d.periods.today;
    const yDay = d.periods.yesterday;
    $("kpiToday").textContent = fmtTok(tDay[k]);
    $("kpiTodaySub").innerHTML = L.kpiSub(fmtInt(tDay.calls), fmtTok(tDay[k] / Math.max(1, tDay.active_hours)));

    $("kpiYesterday").textContent = fmtTok(yDay[k]);
    $("kpiYesterdaySub").innerHTML = L.kpiSub(fmtInt(yDay.calls), fmtTok(yDay[k] / Math.max(1, yDay.active_hours)));

    $("kpiCache").textContent = `${p.cache_hit_pct.toFixed(1)}%`;
    $("kpiCacheSub").textContent = L.savingsSub(estimate(p, "savings_usd"));

    $("kpiCost").textContent = estimate(p);
    $("kpiCostSub").textContent = L.pricedSub(fmtInt(p.calls - p.unpriced_calls), fmtInt(p.calls));
  }

  function renderBurnStrip() {
    if (!$("burn5hVal")) return;
    const d = state.data;
    const L = t();
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const rk = state.mode === "total" ? "rate_per_hour_total" : "rate_per_hour_fresh";
    const b5 = d.burn_rate?.last_5h || { calls: 0, total_all: 0, fresh_io: 0, rate_per_hour_total: 0, rate_per_hour_fresh: 0 };
    const b24 = d.burn_rate?.last_24h || { calls: 0, total_all: 0, fresh_io: 0, rate_per_hour_total: 0, rate_per_hour_fresh: 0 };
    const maxRef = Math.max(1, b24[k]);

    $("burn5hVal").textContent = fmtTok(b5[k]);
    $("burn5hBar").style.width = `${Math.min(100, b5[k] > 0 ? Math.max(4, (b5[k] / maxRef) * 100) : 0)}%`;
    $("burn5hSub").innerHTML = L.burnSub(fmtInt(b5.calls), fmtTok(b5[rk] || 0), escapeHtml(estimate(b5)));

    $("burn24hVal").textContent = fmtTok(b24[k]);
    const weekAvgDay = Math.max(1, (d.periods.week?.[k] || 0) / 7);
    $("burn24hBar").style.width = `${Math.min(100, b24[k] > 0 ? Math.max(4, (b24[k] / Math.max(b24[k], weekAvgDay)) * 100) : 0)}%`;
    $("burn24hSub").innerHTML = L.burnSub(fmtInt(b24.calls), fmtTok(b24[rk] || 0), escapeHtml(estimate(b24)));

    const curW = d.periods.week?.[k] || 0;
    const prevW = d.previous_periods?.week?.[k] || 0;
    const deltaEl = $("burnPaceDelta");
    if (prevW > 0) {
      const pct = ((curW - prevW) / prevW) * 100;
      deltaEl.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
      deltaEl.className = `delta num ${pct > 0 ? "up" : ""}`;
      deltaEl.classList.remove("hidden");
      $("burnPaceSub").innerHTML = L.paceSub(fmtTok(curW), fmtTok(prevW));
    } else {
      deltaEl.classList.add("hidden");
      $("burnPaceSub").textContent = L.paceNoPrev;
    }
  }

  function renderAccounting() {
    if (!$("acctGrid") || !$("acctBar") || !$("acctFormula")) return;
    const d = state.data;
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const p = d.periods[pKey] || {};
    const u = p.uncached || 0;
    const cw = p.cache_write || 0;
    const c = p.cached || 0;
    const o = p.output || 0;
    const r = p.reasoning || 0;
    const tot = u + cw + c + o;
    const fresh = u + cw + o;
    const denom = Math.max(1, tot);
    const pct = (v) => ((v / denom) * 100).toFixed(1);
    const reasPct = o > 0 ? ((r / o) * 100).toFixed(1) : "0.0";

    const segs = [
      ["u", u], ["cw", cw], ["c", c], ["o", o],
    ].filter(([, v]) => v > 0);
    $("acctBar").innerHTML = segs
      .map(([cls, v]) => `<span class="acct-seg acct-seg-${cls}" style="width:${((v / denom) * 100).toFixed(2)}%"></span>`)
      .join("");

    const cards = [
      { cls: "sw-u", lbl: L.acctUncached, val: u, sub: L.acctOfTotal(pct(u)), included: false },
      { cls: "sw-cw", lbl: L.acctCacheWrite, val: cw, sub: L.acctOfTotal(pct(cw)), included: false },
      {
        cls: "sw-c", lbl: L.acctCached, val: c,
        sub: `${L.acctOfTotal(pct(c))} · ${L.acctSavingsTag(escapeHtml(estimate(p, "savings_usd")))}`,
        included: false,
      },
      { cls: "sw-o", lbl: L.acctOutput, val: o, sub: L.acctOfTotal(pct(o)), included: false },
      {
        cls: "", lbl: L.acctReasoning, val: r,
        sub: `${L.acctOfOutput(reasPct)} · ${L.acctReasoningNote}`,
        included: true,
      },
    ];
    $("acctGrid").innerHTML = cards
      .map(
        (card) => `<div class="acct-card${card.included ? " is-included" : ""}">
          <div class="acct-lbl">${card.cls ? `<span class="sw ${card.cls}"></span>` : ""}<span>${escapeHtml(card.lbl)}</span></div>
          <div class="acct-val num">${fmtTok(card.val)}</div>
          <div class="acct-exact num">${fmtInt(card.val)} ${escapeHtml(L.acctExactUnit)}</div>
          <div class="acct-sub">${card.sub}</div>
        </div>`
      )
      .join("");

    const hitPct = (p.cache_hit_pct || 0).toFixed(1);
    $("acctFormula").innerHTML = `
      <span><strong>${escapeHtml(L.acctTotalFormulaLbl)}:</strong> <code>${fmtInt(u)} + ${fmtInt(cw)} + ${fmtInt(c)} + ${fmtInt(o)} = ${fmtInt(tot)}</code></span>
      <span><strong>${escapeHtml(L.acctFreshFormulaLbl)}:</strong> <code>${fmtInt(u)} + ${fmtInt(cw)} + ${fmtInt(o)} = ${fmtInt(fresh)}</code></span>
      <span><strong>${escapeHtml(L.acctCacheFormulaLbl)}:</strong> <code>${fmtInt(c)} / (${fmtInt(u)} + ${fmtInt(c)} + ${fmtInt(cw)}) = ${hitPct}%</code></span>
    `;
  }

  function renderDailyChart() {
    const d = state.data;
    const L = t();
    const days = d.daily || [];
    const svg = $("dailySvg");
    const W = 1000, H = 250, padL = 56, padR = 16, padT = 26, padB = 40;
    const cw = W - padL - padR;
    const ch = H - padT - padB;

    const totK = state.mode === "total" ? "total_all" : "fresh_io";
    const agK = state.mode === "total" ? "ag_total" : "ag_fresh";
    const cxK = state.mode === "total" ? "cx_total" : "cx_fresh";
    const clK = state.mode === "total" ? "cl_total" : "cl_fresh";
    const dsK = state.mode === "total" ? "ds_total" : "ds_fresh";

    $("dailyTitle").textContent = `${L.dailyTitleBase} (${d.window_start} – ${d.today})`;
    $("dailySub").textContent = state.mode === "total" ? L.dailySubTotal : L.dailySubFresh;

    const maxV = Math.max(1, ...days.map((x) => x[totK])) * 1.15;
    const weekAvg = d.periods.week[totK] / 7;
    const slotW = cw / Math.max(1, days.length);
    const barW = Math.max(4, Math.min(48, slotW * 0.68));
    const weekStartIdx = Math.max(0, days.length - 7);
    const labelEvery = days.length <= 10 ? 1 : days.length <= 35 ? 3 : 7;

    const cLine = cv("--line");
    const cMuted = cv("--ink-2");
    const cInk = cv("--ink");
    const cAg = cv("--ag");
    const cCx = cv("--cx");
    const cCl = cv("--cl");
    const cDs = cv("--ds");
    const cPeak = cv("--peak");
    const cSurface = cv("--surface");

    let s = "";
    const bandX = padL + weekStartIdx * slotW;
    s += `<rect x="${bandX}" y="${padT - 8}" width="${cw - weekStartIdx * slotW}" height="${ch + 8}" rx="6" fill="var(--inset)" opacity="0.7"/>`;

    for (let i = 0; i <= 4; i++) {
      const val = (maxV / 4) * i;
      const y = padT + ch - (val / maxV) * ch;
      s += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${cLine}" stroke-dasharray="${i === 0 ? "" : "2,4"}"/>`;
      s += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" font-size="10.5" fill="${cMuted}" class="num">${fmtTok(val)}</text>`;
    }

    days.forEach((row, idx) => {
      const cx = padL + idx * slotW + slotW / 2;
      const bx = cx - barW / 2;
      const agV = row[agK] || 0;
      const cxV = row[cxK] || 0;
      const clV = row[clK] || 0;
      const dsV = row[dsK] || 0;
      const totV = agV + cxV + clV + dsV;
      const op = idx >= weekStartIdx ? 1 : 0.72;

      const agH = (agV / maxV) * ch;
      const cxH = (cxV / maxV) * ch;
      const clH = (clV / maxV) * ch;
      const dsH = (dsV / maxV) * ch;
      let topY = padT + ch;

      if (agV > 0) {
        topY -= agH;
        s += `<rect x="${bx}" y="${topY}" width="${barW}" height="${Math.max(1.5, agH)}" rx="${cxV + clV + dsV > 0 ? 0 : 3}" fill="${cAg}" opacity="${op}"/>`;
      }
      if (cxV > 0) {
        topY -= cxH;
        s += `<rect x="${bx}" y="${topY}" width="${barW}" height="${Math.max(1.5, cxH)}" rx="${clV + dsV > 0 ? 0 : 3}" fill="${cCx}" opacity="${op}"/>`;
      }
      if (clV > 0) {
        topY -= clH;
        s += `<rect x="${bx}" y="${topY}" width="${barW}" height="${Math.max(1.5, clH)}" rx="${dsV > 0 ? 0 : 3}" fill="${cCl}" opacity="${op}"/>`;
      }
      if (dsV > 0) {
        topY -= dsH;
        s += `<rect x="${bx}" y="${topY}" width="${barW}" height="${Math.max(1.5, dsH)}" rx="3" fill="${cDs}" opacity="${op}"/>`;
      }

      if (totV > 0 && (days.length <= 14 || totV >= maxV * 0.42 || idx === days.length - 1)) {
        s += `<text x="${cx}" y="${topY - 6}" text-anchor="middle" direction="ltr" font-size="10.5" font-weight="600" fill="${cInk}" class="num">${fmtTok(totV)}</text>`;
      } else if (totV === 0 && days.length <= 10) {
        s += `<text x="${cx}" y="${padT + ch - 5}" text-anchor="middle" font-size="10" fill="${cMuted}">—</text>`;
      }

      if (idx % labelEvery === 0 || idx === days.length - 1) {
        const isLast = idx === days.length - 1;
        s += `<text x="${cx}" y="${H - 18}" text-anchor="middle" font-size="10.5" font-weight="${isLast ? 700 : 500}" fill="${isLast ? cInk : cMuted}" class="num">${row.day.slice(5)}</text>`;
        if (days.length <= 10) {
          s += `<text x="${cx}" y="${H - 4}" text-anchor="middle" font-size="10" fill="${cMuted}">${(L.wd && L.wd[row.wd]) || row.wd}</text>`;
        }
      }
      s += `<rect x="${padL + idx * slotW}" y="${padT}" width="${slotW}" height="${ch + 34}" fill="transparent" style="cursor:pointer" data-idx="${idx}" class="dhit"/>`;
    });

    const avgY = padT + ch - (weekAvg / maxV) * ch;
    s += `<line x1="${bandX}" y1="${avgY}" x2="${W - padR}" y2="${avgY}" stroke="${cPeak}" stroke-width="1.8" stroke-dasharray="5,4"/>`;
    const pillX = Math.min(W - padR - 56, Math.max(bandX + 56, bandX + (cw - weekStartIdx * slotW) / 2));
    const pillY = Math.max(4, avgY - 21);
    s += `<rect x="${pillX - 52}" y="${pillY}" width="104" height="17" rx="4" fill="${cSurface}" stroke="${cPeak}" stroke-width="1"/>`;
    s += `<text x="${pillX}" y="${pillY + 12}" text-anchor="middle" direction="ltr" font-size="10" font-weight="700" fill="${cPeak}" class="num">avg ${fmtTok(weekAvg)}/d</text>`;

    svg.innerHTML = s;
    svg.querySelectorAll(".dhit").forEach((el) => {
      el.addEventListener("mousemove", (ev) => {
        const row = days[+el.dataset.idx];
        showTT(
          ev,
          `<div class="tt-head">${(L.wd && L.wd[row.wd]) || row.wd} <span class="num">${row.day}</span></div>
           <div class="tt-row"><span>${L.ttTotal}</span><span class="num">${fmtTok(row.total_all)}</span></div>
           <div class="tt-row"><span>${L.ttFresh}</span><span class="num">${fmtTok(row.fresh_io)}</span></div>
           <div class="tt-row"><span>Antigravity</span><span class="num">${fmtTok(row[agK] || 0)}</span></div>
           <div class="tt-row"><span>Codex</span><span class="num">${fmtTok(row[cxK] || 0)}</span></div>
           <div class="tt-row"><span>Claude Code</span><span class="num">${fmtTok(row[clK] || 0)}</span></div>
           <div class="tt-row"><span>DeepSeek</span><span class="num">${fmtTok(row[dsK] || 0)}</span></div>
           <div class="tt-row"><span>${L.ttCalls}</span><span class="num">${fmtInt(row.calls)}</span></div>
           <div class="tt-row"><span>${L.ttCache}</span><span class="num">${row.cache_hit_pct.toFixed(1)}%</span></div>
           <div class="tt-row"><span>${L.ttCost}</span><span class="num">${estimate(row)}</span></div>`
        );
      });
      el.addEventListener("mouseleave", hideTT);
    });
  }

  function renderHourlyChart() {
    const d = state.data;
    const L = t();
    const hT = d.hourly[d.today] || [];
    const hY = d.hourly[d.yesterday] || [];
    const k = state.mode === "total" ? "total" : "fresh";
    const svg = $("hourlySvg");
    const W = 640, H = 210, padL = 48, padR = 12, padT = 16, padB = 26;
    const cw = W - padL - padR;
    const ch = H - padT - padB;
    const maxV = Math.max(1, ...hT.map((x) => x[k]), ...hY.map((x) => x[k])) * 1.15;
    const slotW = cw / 24;
    const bw = Math.max(4, slotW * 0.36);

    const cLine = cv("--line");
    const cMuted = cv("--ink-2");
    const cAg = cv("--ag");
    const cPeak = cv("--peak");

    let s = "";
    for (let i = 0; i <= 3; i++) {
      const val = (maxV / 3) * i;
      const y = padT + ch - (val / maxV) * ch;
      s += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${cLine}" stroke-dasharray="${i === 0 ? "" : "2,4"}"/>`;
      s += `<text x="${padL - 6}" y="${y + 3.5}" text-anchor="end" font-size="10" fill="${cMuted}" class="num">${fmtTok(val)}</text>`;
    }

    for (let h = 0; h < 24; h++) {
      const x0 = padL + h * slotW;
      const vY = (hY[h] || {})[k] || 0;
      const vT = (hT[h] || {})[k] || 0;
      if (vY > 0) {
        const hh = (vY / maxV) * ch;
        s += `<rect x="${x0 + slotW / 2 - bw - 0.5}" y="${padT + ch - hh}" width="${bw}" height="${Math.max(1.5, hh)}" rx="2" fill="${cPeak}" opacity="0.82"/>`;
      }
      if (vT > 0) {
        const hh = (vT / maxV) * ch;
        s += `<rect x="${x0 + slotW / 2 + 0.5}" y="${padT + ch - hh}" width="${bw}" height="${Math.max(1.5, hh)}" rx="2" fill="${cAg}"/>`;
      }
      if (h % 3 === 0 || h === 23) {
        s += `<text x="${x0 + slotW / 2}" y="${H - 7}" text-anchor="middle" font-size="10" fill="${cMuted}" class="num">${String(h).padStart(2, "0")}</text>`;
      }
      s += `<rect x="${x0}" y="${padT}" width="${slotW}" height="${ch + 18}" fill="transparent" style="cursor:pointer" data-h="${h}" class="hhit"/>`;
    }

    svg.innerHTML = s;
    svg.querySelectorAll(".hhit").forEach((el) => {
      el.addEventListener("mousemove", (ev) => {
        const h = +el.dataset.h;
        const a = hT[h] || { total: 0, fresh: 0, calls: 0 };
        const b = hY[h] || { total: 0, fresh: 0, calls: 0 };
        showTT(
          ev,
          `<div class="tt-head">${L.ttHour} <span class="num">${String(h).padStart(2, "0")}:00</span></div>
           <div class="tt-row"><span>${L.ttToday}</span><span class="num">${fmtTok(a[k])} (${a.calls})</span></div>
           <div class="tt-row"><span>${L.ttYesterday}</span><span class="num">${fmtTok(b[k])} (${b.calls})</span></div>`
        );
      });
      el.addEventListener("mouseleave", hideTT);
    });
  }

  function renderSources() {
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const p = state.data.periods[pKey];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const rows = [...(state.data.sources[pKey] || [])].sort((a, b) => b[k] - a[k]);
    const denom = Math.max(1, p[k]);
    $("sourcesSub").textContent = periodTitle();

    if (!rows.length) {
      $("sourcesList").innerHTML = `<div class="empty-cell">${L.noDataPeriod}</div>`;
    } else {
      $("sourcesList").innerHTML = rows
        .map((r) => {
          const pct = (r[k] / denom) * 100;
          const color = r.source.startsWith("codex")
            ? "var(--cx)"
            : r.source.startsWith("claude")
              ? "var(--cl)"
              : r.source.startsWith("dsh")
                ? "var(--ds)"
                : "var(--ag)";
          return `<div class="src-item">
            <div class="src-top">
              <span>${escapeHtml(srcLabel(r.source))}</span>
              <span class="num">${fmtTok(r[k])} (${pct.toFixed(1)}%)</span>
            </div>
            <div class="src-bar"><span style="width:${Math.min(100, pct)}%;background:${color}"></span></div>
            <div class="src-meta">
              <span>${L.sessMeta(fmtInt(r.sessions), fmtInt(r.calls))}</span>
              <span class="num">${estimate(r)}</span>
            </div>
          </div>`;
        })
        .join("");
    }

    $("outputBreakdown").innerHTML = `
      <div class="meter-row"><span>${L.meterUncached}</span><strong class="num">${fmtTok(p.uncached || 0)}</strong></div>
      <div class="meter-row"><span>${L.meterCacheWrite}</span><strong class="num">${fmtTok(p.cache_write || 0)}</strong></div>
      <div class="meter-row"><span>${L.meterCached}</span><strong class="num">${fmtTok(p.cached || 0)}</strong></div>
      <div class="meter-row"><span>${L.meterOutput}</span><strong class="num">${fmtTok(p.output || 0)}</strong></div>
      <div class="meter-row"><span>${L.meterReasoning}</span><strong class="num">${fmtTok(p.reasoning || 0)} (${(p.reas_pct || 0).toFixed(1)}%)</strong></div>
    `;
  }

  function renderHeatmap() {
    const d = state.data;
    const L = t();
    const days = d.daily || [];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const maxV = Math.max(1, ...days.map((x) => x[k]));
    const dayUnit = state.lang === "ar" ? "يوم" : "days";
    $("heatmapSub").textContent = `${d.window_start} – ${d.today} (${days.length} ${dayUnit})`;

    $("heatmapGrid").innerHTML = days
      .map((row, idx) => {
        const v = row[k];
        let lvl = 0;
        if (v > 0) {
          const ratio = v / maxV;
          lvl = ratio > 0.72 ? 4 : ratio > 0.42 ? 3 : ratio > 0.16 ? 2 : 1;
        }
        const cls = row.day === d.today ? "heat-cell is-today" : "heat-cell";
        return `<div class="${cls} hc-${lvl}" data-idx="${idx}" title="${row.day}"></div>`;
      })
      .join("");

    $("heatmapGrid")
      .querySelectorAll(".heat-cell")
      .forEach((el) => {
        el.addEventListener("mousemove", (ev) => {
          const row = days[+el.dataset.idx];
          showTT(
            ev,
            `<div class="tt-head"><span class="num">${row.day}</span></div>
             <div class="tt-row"><span>${L.ttUsage}</span><span class="num">${fmtTok(row[k])}</span></div>
             <div class="tt-row"><span>${L.ttCalls}</span><span class="num">${fmtInt(row.calls)}</span></div>
             <div class="tt-row"><span>${L.ttCost}</span><span class="num">${estimate(row)}</span></div>`
          );
        });
        el.addEventListener("mouseleave", hideTT);
      });
  }

  function renderProjects() {
    if (!$("projectsBody")) return;
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const p = state.data.periods[pKey];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const denom = Math.max(1, p[k]);
    const rows = [...((state.data.projects && state.data.projects[pKey]) || [])].sort((a, b) => b[k] - a[k]);
    $("projectsSub").textContent = periodTitle();

    if (!rows.length) {
      $("projectsBody").innerHTML = `<tr><td colspan="7" class="empty-cell">${L.projectsEmpty}</td></tr>`;
      if ($("projectsFoot")) $("projectsFoot").innerHTML = "";
      return;
    }

    $("projectsBody").innerHTML = rows
      .slice(0, 20)
      .map((row) => {
        const pct = (row[k] / denom) * 100;
        const label = row.project ? escapeHtml(row.project) : escapeHtml(L.projectUnassigned);
        const badges = (row.providers || []).map((pv) => providerBadge(pv)).join("");
        const barCol = row.providers?.length === 1 ? providerColor(row.providers[0]) : "var(--ag)";
        return `<tr>
          <td><span class="${row.project ? "proj-name" : ""}" title="${label}">${label}</span></td>
          <td>${badges || "—"}</td>
          <td class="num">${fmtInt(row.calls)}</td>
          <td class="num">${fmtInt(row.sessions)}</td>
          <td><span class="num">${pct.toFixed(1)}%</span><span class="share-track"><span class="share-fill" style="width:${Math.min(100, pct)}%;background:${barCol}"></span></span></td>
          <td class="num">${fmtTok(row[k])}</td>
          <td class="num">${estimate(row)}</td>
        </tr>`;
      })
      .join("");
    if ($("projectsFoot")) {
      $("projectsFoot").innerHTML = `<tr>
        <td>${escapeHtml(L.colTotalsRow)}</td>
        <td>—</td>
        <td class="num">${fmtInt(p.calls)}</td>
        <td class="num">${fmtInt(p.sessions)}</td>
        <td class="num">100.0%</td>
        <td class="num">${fmtTok(p[k])}</td>
        <td class="num">${estimate(p)}</td>
      </tr>`;
    }
  }

  function renderModels() {
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const p = state.data.periods[pKey];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const denom = Math.max(1, p[k]);
    $("modelsSub").textContent = periodTitle();

    document.querySelectorAll("#modelsTable th.sortable").forEach((th) => {
      th.classList.remove("sorted-asc", "sorted-desc");
      if (th.dataset.sort === state.sortBy) {
        th.classList.add(state.sortDir === "asc" ? "sorted-asc" : "sorted-desc");
      }
    });

    const rows = [...(state.data.models[pKey] || [])];
    rows.sort((a, b) => {
      if (state.sortBy === "cost_usd" && a.priced !== b.priced) return a.priced ? -1 : 1;
      const av = state.sortBy === "share" ? a[k] : a[state.sortBy];
      const bv = state.sortBy === "share" ? b[k] : b[state.sortBy];
      return state.sortDir === "asc" ? av - bv : bv - av;
    });

    if (!rows.length) {
      $("modelsBody").innerHTML = `<tr><td colspan="11" class="empty-cell">${L.noCallsPeriod}</td></tr>`;
      if ($("modelsFoot")) $("modelsFoot").innerHTML = "";
      return;
    }

    $("modelsBody").innerHTML = rows
      .map((m) => {
        const pct = (m[k] / denom) * 100;
        const barCol = providerColor(m.provider);
        return `<tr>
          <td><span class="model-id">${escapeHtml(m.model)}</span>${providerBadge(m.provider)}</td>
          <td class="num">${fmtInt(m.calls)}</td>
          <td><span class="num">${pct.toFixed(1)}%</span><span class="share-track"><span class="share-fill" style="width:${Math.min(100, pct)}%;background:${barCol}"></span></span></td>
          <td class="num">${fmtTok(m.uncached || 0)}</td>
          <td class="num">${fmtTok(m.cache_write || 0)}</td>
          <td class="num">${fmtTok(m.cached || 0)}</td>
          <td class="num">${fmtTok(m.output || 0)} <span style="color:var(--ink-2);font-size:11px">(${fmtTok(m.reasoning || 0)})</span></td>
          <td class="num">${fmtTok(m.fresh_io || 0)}</td>
          <td class="num">${fmtTok(m.total_all || 0)}</td>
          <td class="num">${(m.cache_hit_pct || 0).toFixed(1)}%</td>
          <td class="num">${estimate(m)}</td>
        </tr>`;
      })
      .join("");
    if ($("modelsFoot")) {
      $("modelsFoot").innerHTML = `<tr>
        <td>${escapeHtml(L.colTotalsRow)} (${fmtInt(rows.length)})</td>
        <td class="num">${fmtInt(p.calls)}</td>
        <td class="num">100.0%</td>
        <td class="num">${fmtTok(p.uncached || 0)}</td>
        <td class="num">${fmtTok(p.cache_write || 0)}</td>
        <td class="num">${fmtTok(p.cached || 0)}</td>
        <td class="num">${fmtTok(p.output || 0)} <span style="color:var(--ink-2);font-size:11px">(${fmtTok(p.reasoning || 0)})</span></td>
        <td class="num">${fmtTok(p.fresh_io || 0)}</td>
        <td class="num">${fmtTok(p.total_all || 0)}</td>
        <td class="num">${(p.cache_hit_pct || 0).toFixed(1)}%</td>
        <td class="num">${estimate(p)}</td>
      </tr>`;
    }
  }

  function renderSessions() {
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const allRows = state.data.sessions[pKey] || [];
    const q = state.search.trim().toLowerCase();
    const rows = q
      ? allRows.filter(
          (s) =>
            s.session_full.toLowerCase().includes(q) ||
            (s.title || "").toLowerCase().includes(q) ||
            (s.project || "").toLowerCase().includes(q) ||
            s.models.some((m) => m.toLowerCase().includes(q)) ||
            srcLabel(s.source).toLowerCase().includes(q)
        )
      : [...allRows];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    rows.sort((a, b) => b[k] - a[k]);
    const visible = rows.slice(0, state.sessionLimit);
    $("sessionsSub").textContent = L.sessionsSubFmt(
      periodTitle(),
      metricName(),
      fmtInt(visible.length),
      fmtInt(rows.length),
      !!q,
      fmtInt(allRows.length)
    );
    $("moreSessions").classList.toggle("hidden", visible.length >= rows.length);

    if (!rows.length) {
      $("sessionsBody").innerHTML = `<tr><td colspan="9" class="empty-cell">${q ? L.noSearchMatches : L.noSessionsPeriod}</td></tr>`;
      if ($("sessionsFoot")) $("sessionsFoot").innerHTML = "";
      return;
    }

    $("sessionsBody").innerHTML = visible
      .map((s) => {
        const dt = s.days.length > 1 ? `${s.days[0].slice(5)}–${s.days[s.days.length - 1].slice(5)}` : s.days[0].slice(5);
        const subMeta = [s.project, s.title].filter(Boolean).join(" · ");
        const titleHtml = subMeta ? `<span class="sess-title" title="${escapeHtml(subMeta)}">${escapeHtml(subMeta)}</span>` : "";
        return `<tr>
          <td><span class="num">${escapeHtml(s.session)}</span>${titleHtml}</td>
          <td>${escapeHtml(srcLabel(s.source))}</td>
          <td class="num">${escapeHtml(dt)}</td>
          <td class="num" style="font-size:11.5px">${escapeHtml(s.models.join(", "))}</td>
          <td class="num">${fmtInt(s.calls)}</td>
          <td class="num">${fmtTok(s.total_all)}</td>
          <td class="num">${fmtTok(s.fresh_io)}</td>
          <td class="num">${s.cache_hit_pct.toFixed(1)}%</td>
          <td class="num">${estimate(s)}</td>
        </tr>`;
      })
      .join("");
    if ($("sessionsFoot")) {
      const fCalls = rows.reduce((acc, s) => acc + (s.calls || 0), 0);
      const fTot = rows.reduce((acc, s) => acc + (s.total_all || 0), 0);
      const fFresh = rows.reduce((acc, s) => acc + (s.fresh_io || 0), 0);
      $("sessionsFoot").innerHTML = `<tr>
        <td>${escapeHtml(L.colTotalsRow)} (${fmtInt(rows.length)})</td>
        <td>—</td><td>—</td><td>—</td>
        <td class="num">${fmtInt(fCalls)}</td>
        <td class="num">${fmtTok(fTot)}</td>
        <td class="num">${fmtTok(fFresh)}</td>
        <td class="num">—</td>
        <td class="num">—</td>
      </tr>`;
    }
  }

  function renderAll() {
    if (state.view === "models") return renderInventory();
    if (!state.data) return;
    renderStatus();
    renderProviderBar();
    renderLedger();
    renderBurnStrip();
    renderAccounting();
    renderDailyChart();
    renderHourlyChart();
    renderSources();
    renderHeatmap();
    renderProjects();
    renderModels();
    renderSessions();
  }

  function buildPrintableHtml() {
    const d = state.data;
    const L = t();
    const pKey = PERIOD_TO_KEY[state.period];
    const p = d.periods[pKey];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const dir = state.lang === "ar" ? "rtl" : "ltr";
    const models = (d.models[pKey] || []).slice(0, 20);
    const sources = d.sources?.[pKey] || [];
    const projects = (d.projects?.[pKey] || []).slice(0, 12);
    const sessions = [...(d.sessions?.[pKey] || [])].sort((a, b) => (b[k] || 0) - (a[k] || 0)).slice(0, 10);
    const denom = Math.max(1, p[k]);
    const totAll = (p.uncached || 0) + (p.cache_write || 0) + (p.cached || 0) + (p.output || 0);
    const totDenom = Math.max(1, totAll);
    const b5 = d.burn_rate?.last_5h || { total_all: 0, fresh_io: 0, calls: 0 };
    const b24 = d.burn_rate?.last_24h || { total_all: 0, fresh_io: 0, calls: 0 };
    const daily = d.daily || [];
    const maxDay = Math.max(1, ...daily.map((x) => x[k] || 0));
    const barW = daily.length ? Math.max(6, Math.floor(660 / daily.length) - 3) : 20;
    const bars = daily.map((row, i) => {
      const val = row[k] || 0;
      const h = Math.round((val / maxDay) * 86);
      const x = 10 + i * (barW + 3);
      return `<rect x="${x}" y="${96 - h}" width="${barW}" height="${Math.max(1, h)}" rx="2" fill="#1d4ed8"/>`;
    }).join("");
    const svgW = Math.max(240, 20 + daily.length * (barW + 3));

    const acctSegs = [
      ["#2563eb", p.uncached || 0],
      ["#7c3aed", p.cache_write || 0],
      ["#0d9488", p.cached || 0],
      ["#d97706", p.output || 0],
    ].filter(([, v]) => v > 0).map(([col, v]) => `<span style="display:block;height:100%;background:${col};width:${((v / totDenom) * 100).toFixed(2)}%"></span>`).join("");

    const modelRows = models.map((m) => `<tr>
      <td style="font-family:monospace;direction:ltr">${escapeHtml(m.model)}</td>
      <td>${escapeHtml(providerLabel(m.provider))}</td>
      <td class="num">${fmtInt(m.calls)}</td>
      <td class="num">${fmtTok(m.uncached || 0)}</td>
      <td class="num">${fmtTok(m.cache_write || 0)}</td>
      <td class="num">${fmtTok(m.cached || 0)}</td>
      <td class="num">${fmtTok(m.output || 0)} (${fmtTok(m.reasoning || 0)})</td>
      <td class="num">${fmtTok(m.fresh_io || 0)}</td>
      <td class="num">${fmtTok(m.total_all || 0)}</td>
      <td class="num">${(m.cache_hit_pct || 0).toFixed(1)}%</td>
      <td class="num">${escapeHtml(estimate(m))}</td>
    </tr>`).join("");

    const sourceRows = sources.map((s) => `<tr>
      <td>${escapeHtml(srcLabel(s.source))}</td>
      <td class="num">${fmtInt(s.sessions)}</td>
      <td class="num">${fmtInt(s.calls)}</td>
      <td class="num">${fmtTok(s.uncached || 0)}</td>
      <td class="num">${fmtTok(s.cache_write || 0)}</td>
      <td class="num">${fmtTok(s.cached || 0)}</td>
      <td class="num">${fmtTok(s.output || 0)}</td>
      <td class="num">${fmtTok(s[k] || 0)}</td>
      <td class="num">${escapeHtml(estimate(s))}</td>
    </tr>`).join("");

    const projectRows = projects.map((pr) => `<tr>
      <td class="num">${escapeHtml(pr.project || L.projectUnassigned)}</td>
      <td>${escapeHtml((pr.providers || []).map(providerLabel).join(", "))}</td>
      <td class="num">${fmtInt(pr.calls)}</td>
      <td class="num">${fmtTok(pr[k])}</td>
      <td class="num">${((pr[k] / denom) * 100).toFixed(1)}%</td>
      <td class="num">${escapeHtml(estimate(pr))}</td>
    </tr>`).join("");

    const sessionRows = sessions.map((s) => `<tr>
      <td class="num">${escapeHtml(s.session)}${s.project ? ` (${escapeHtml(s.project)})` : ""}</td>
      <td>${escapeHtml(srcLabel(s.source))}</td>
      <td class="num">${fmtInt(s.calls)}</td>
      <td class="num">${fmtTok(s.total_all)}</td>
      <td class="num">${fmtTok(s.fresh_io)}</td>
      <td class="num">${(s.cache_hit_pct || 0).toFixed(1)}%</td>
      <td class="num">${escapeHtml(estimate(s))}</td>
    </tr>`).join("");

    const methodList = (L.htmlMethodologyBody || []).map((line) => `<li>${escapeHtml(line)}</li>`).join("");

    return `<!DOCTYPE html>
<html lang="${state.lang}" dir="${dir}">
<head>
<meta charset="utf-8">
<title>${escapeHtml(L.pageTitle)} — ${escapeHtml(periodTitle())}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; font-family: "Segoe UI", Tahoma, sans-serif; color: #0e1726; background: #fff; font-size: 11px; line-height: 1.4; }
  .wrap { max-width: 960px; margin: 0 auto; }
  .hdr { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0e1726; padding-bottom: 10px; margin-bottom: 12px; gap: 16px; }
  h1 { margin: 0; font-size: 21px; }
  .sub { color: #516076; font-size: 11px; margin-top: 2px; }
  .print-btn { padding: 6px 12px; border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; cursor: pointer; font-weight: 600; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
  .kpi { border: 1px solid #dce2ea; border-radius: 6px; padding: 8px 10px; }
  .lbl { color: #516076; font-size: 10px; }
  .val { font-size: 18px; font-weight: 700; margin-top: 2px; }
  .num { font-family: Consolas, monospace; font-variant-numeric: tabular-nums; direction: ltr; unicode-bidi: isolate; }
  .sec { margin-top: 12px; }
  h2 { font-size: 12.5px; margin: 0 0 6px; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px; }
  .bar { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: #edf1f5; margin-bottom: 8px; }
  .acct { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin-bottom: 6px; }
  .ac { border: 1px solid #dce2ea; border-radius: 5px; padding: 6px 8px; background: #f8fafc; }
  .ac.inc { background: #fff; border-style: dashed; }
  .formula { font-size: 10.5px; color: #334155; display: flex; flex-wrap: wrap; gap: 6px 16px; }
  code { font-family: Consolas, monospace; background: #f1f5f9; padding: 1px 4px; border-radius: 3px; direction: ltr; unicode-bidi: isolate; }
  table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
  th, td { text-align: start; padding: 4px 6px; border-bottom: 1px solid #e2e8f0; white-space: nowrap; }
  th { color: #516076; font-weight: 600; }
  tfoot td { font-weight: 700; background: #f8fafc; border-top: 1px solid #cbd5e1; }
  .method { margin-top: 12px; padding: 8px 12px; border: 1px solid #dce2ea; border-radius: 6px; background: #f8fafc; font-size: 10px; color: #334155; }
  .method ul { margin: 4px 0 0; padding-inline-start: 16px; }
  .foot { margin-top: 12px; padding-top: 6px; border-top: 1px solid #dce2ea; font-size: 10px; color: #64748b; }
  @media print { .print-btn { display: none; } body { padding: 6px; } .sec, .method { break-inside: avoid; } }
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div>
      <h1>AiUsesReport</h1>
      <div class="sub">${escapeHtml(L.htmlSubtitle)}</div>
      <div class="sub">${escapeHtml(periodTitle())} · ${escapeHtml(providerLabel(d.provider_filter))} · ${escapeHtml(metricName())}</div>
    </div>
    <div style="text-align:end">
      <div class="sub">${escapeHtml(L.htmlGenerated)}: <span class="num">${escapeHtml(d.generated_at)}</span> (${escapeHtml(d.tz_label)})</div>
      <button type="button" class="print-btn" onclick="window.print()">${escapeHtml(L.printBtn)}</button>
    </div>
  </div>
  <div class="kpis">
    <div class="kpi"><div class="lbl">${escapeHtml(metricName())}</div><div class="val num">${fmtTok(p[k])}</div><div class="sub">${fmtInt(p.calls)} ${escapeHtml(L.colCalls)} · ${fmtInt(p.sessions)} ${escapeHtml(L.colSession)}</div></div>
    <div class="kpi"><div class="lbl">${escapeHtml(L.cacheEff)}</div><div class="val num">${p.cache_hit_pct.toFixed(1)}%</div><div class="sub">${escapeHtml(L.savingsSub(estimate(p, "savings_usd")))}</div></div>
    <div class="kpi"><div class="lbl">${escapeHtml(L.refCost)}</div><div class="val num">${escapeHtml(estimate(p))}</div><div class="sub">${escapeHtml(L.pricedSub(fmtInt(p.calls - p.unpriced_calls), fmtInt(p.calls)))}</div></div>
    <div class="kpi"><div class="lbl">${escapeHtml(L.burn5hTitle)} / 24h</div><div class="val num">${fmtTok(b5[k])} / ${fmtTok(b24[k])}</div><div class="sub">${fmtInt(b5.calls)} / ${fmtInt(b24.calls)} ${escapeHtml(L.colCalls)}</div></div>
  </div>
  <div class="sec">
    <h2>${escapeHtml(L.acctTitle)}</h2>
    <div class="bar">${acctSegs}</div>
    <div class="acct">
      <div class="ac"><div class="lbl">${escapeHtml(L.acctUncached)}</div><div class="val num" style="font-size:14px">${fmtInt(p.uncached || 0)}</div></div>
      <div class="ac"><div class="lbl">${escapeHtml(L.acctCacheWrite)}</div><div class="val num" style="font-size:14px">${fmtInt(p.cache_write || 0)}</div></div>
      <div class="ac"><div class="lbl">${escapeHtml(L.acctCached)}</div><div class="val num" style="font-size:14px">${fmtInt(p.cached || 0)}</div></div>
      <div class="ac"><div class="lbl">${escapeHtml(L.acctOutput)}</div><div class="val num" style="font-size:14px">${fmtInt(p.output || 0)}</div></div>
      <div class="ac inc"><div class="lbl">${escapeHtml(L.acctReasoning)}</div><div class="val num" style="font-size:14px">${fmtInt(p.reasoning || 0)}</div><div class="lbl">${escapeHtml(L.acctReasoningNote)}</div></div>
    </div>
    <div class="formula">
      <span><strong>${escapeHtml(L.acctTotalFormulaLbl)}:</strong> <code>${fmtInt(p.uncached || 0)} + ${fmtInt(p.cache_write || 0)} + ${fmtInt(p.cached || 0)} + ${fmtInt(p.output || 0)} = ${fmtInt(totAll)}</code></span>
      <span><strong>${escapeHtml(L.acctFreshFormulaLbl)}:</strong> <code>${fmtInt(p.uncached || 0)} + ${fmtInt(p.cache_write || 0)} + ${fmtInt(p.output || 0)} = ${fmtInt(p.fresh_io || 0)}</code></span>
    </div>
  </div>
  <div class="sec">
    <h2>${escapeHtml(L.dailyTitleBase)} (${escapeHtml(d.window_start)} – ${escapeHtml(d.today)})</h2>
    <svg viewBox="0 0 ${svgW} 102" style="width:100%;max-height:98px;border:1px solid #e2e8f0;border-radius:6px;background:#f8fafc">${bars}</svg>
  </div>
  <div class="sec">
    <h2>${escapeHtml(L.modelsTitle)}</h2>
    <table><thead><tr><th>${escapeHtml(L.colModel)}</th><th>${escapeHtml(L.providerAria)}</th><th>${escapeHtml(L.colCalls)}</th><th>${escapeHtml(L.colUncached)}</th><th>${escapeHtml(L.colCacheWrite)}</th><th>${escapeHtml(L.colCached)}</th><th>${escapeHtml(L.colOutput)}</th><th>${escapeHtml(L.colFresh)}</th><th>${escapeHtml(L.colTotal)}</th><th>${escapeHtml(L.colCachePct)}</th><th>${escapeHtml(L.colCost)}</th></tr></thead><tbody>${modelRows || `<tr><td colspan="11">${escapeHtml(L.noCallsPeriod)}</td></tr>`}</tbody><tfoot><tr><td>${escapeHtml(L.colTotalsRow)}</td><td>—</td><td class="num">${fmtInt(p.calls)}</td><td class="num">${fmtTok(p.uncached || 0)}</td><td class="num">${fmtTok(p.cache_write || 0)}</td><td class="num">${fmtTok(p.cached || 0)}</td><td class="num">${fmtTok(p.output || 0)} (${fmtTok(p.reasoning || 0)})</td><td class="num">${fmtTok(p.fresh_io || 0)}</td><td class="num">${fmtTok(p.total_all || 0)}</td><td class="num">${p.cache_hit_pct.toFixed(1)}%</td><td class="num">${escapeHtml(estimate(p))}</td></tr></tfoot></table>
  </div>
  <div class="sec">
    <h2>${escapeHtml(L.sourcesTitle)}</h2>
    <table><thead><tr><th>${escapeHtml(L.colSource)}</th><th>${escapeHtml(L.projectColSessions)}</th><th>${escapeHtml(L.colCalls)}</th><th>${escapeHtml(L.colUncached)}</th><th>${escapeHtml(L.colCacheWrite)}</th><th>${escapeHtml(L.colCached)}</th><th>${escapeHtml(L.colOutput)}</th><th>${escapeHtml(L.projectColTokens)}</th><th>${escapeHtml(L.colCost)}</th></tr></thead><tbody>${sourceRows || `<tr><td colspan="9">${escapeHtml(L.noDataPeriod)}</td></tr>`}</tbody></table>
  </div>
  <div class="sec">
    <h2>${escapeHtml(L.projectsTitle)}</h2>
    <table><thead><tr><th>${escapeHtml(L.projectColName)}</th><th>${escapeHtml(L.projectColAgents)}</th><th>${escapeHtml(L.projectColCalls)}</th><th>${escapeHtml(L.projectColTokens)}</th><th>${escapeHtml(L.projectColShare)}</th><th>${escapeHtml(L.projectColCost)}</th></tr></thead><tbody>${projectRows || `<tr><td colspan="6">${escapeHtml(L.projectsEmpty)}</td></tr>`}</tbody></table>
  </div>
  <div class="sec">
    <h2>${escapeHtml(L.sessionsTitle)}</h2>
    <table><thead><tr><th>${escapeHtml(L.colSession)}</th><th>${escapeHtml(L.colSource)}</th><th>${escapeHtml(L.colCalls)}</th><th>${escapeHtml(L.colTotal)}</th><th>${escapeHtml(L.colFresh)}</th><th>${escapeHtml(L.colCachePct)}</th><th>${escapeHtml(L.colCost)}</th></tr></thead><tbody>${sessionRows || `<tr><td colspan="7">${escapeHtml(L.noSessionsPeriod)}</td></tr>`}</tbody></table>
  </div>
  <div class="method"><strong>${escapeHtml(L.htmlMethodologyTitle)}</strong><ul>${methodList}</ul></div>
  <div class="foot">* ${escapeHtml(pricingNote(d))}. ${escapeHtml(L.footerDisclaimer)}</div>
</div>
</body>
</html>`;
  }

  async function exportHtmlReport() {
    if (!state.data || state.view !== "usage" || state.loading) return;
    const html = buildPrintableHtml();
    const fname = `ai-usage-report-${state.data.provider_filter}-${state.period}-${state.lang}.html`;
    if (typeof window.__AIUSES_EXPORT_HTML__ === "function") {
      await window.__AIUSES_EXPORT_HTML__(html, fname);
      return;
    }
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copySummary() {
    const d = state.data;
    const L = t();
    if (!d || state.view !== "usage" || state.loading) return;
    const p = d.periods[PERIOD_TO_KEY[state.period]];
    const tokens = state.mode === "total" ? p.total_all : p.fresh_io;
    const days = state.period === "today" || state.period === "yesterday" ? 1 : d.window_days;
    const breakdownLine = state.mode === "total"
      ? `${L.acctUncached}: ${fmtInt(p.uncached || 0)} | ${L.acctCacheWrite}: ${fmtInt(p.cache_write || 0)} | ${L.acctCached}: ${fmtInt(p.cached || 0)} | ${L.acctOutput}: ${fmtInt(p.output || 0)} | ${L.acctReasoning}: ${fmtInt(p.reasoning || 0)} (${L.acctReasoningNote})`
      : `${L.acctUncached}: ${fmtInt(p.uncached || 0)} | ${L.acctCacheWrite}: ${fmtInt(p.cache_write || 0)} | ${L.acctOutput}: ${fmtInt(p.output || 0)} | ${L.acctReasoning}: ${fmtInt(p.reasoning || 0)} (${L.acctReasoningNote})`;
    const text = [
      `AiUsesReport (${d.generated_at} ${d.tz_label})`,
      `${periodTitle()} | ${providerLabel(d.provider_filter)} | ${metricName()}`,
      L.copyCalls(fmtInt(tokens), fmtInt(p.calls), fmtInt(p.sessions), p.cache_hit_pct.toFixed(1)),
      breakdownLine,
      days > 1 ? L.copyAvgMulti(fmtInt(tokens / days)) : L.copyAvgSingle(fmtInt(tokens / Math.max(1, p.active_hours))),
      L.copyCost(estimate(p), estimate(p, "savings_usd"), pricingNote(d)),
      ...(p.unpriced_calls ? [L.copyUnpriced(fmtInt(p.unpriced_calls))] : []),
      ...(d.warnings?.length ? [L.copyWarn] : []),
    ].join("\n");
    try {
      if (typeof window.__AIUSES_COPY__ === "function") {
        await window.__AIUSES_COPY__(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      const btn = $("copyBtn");
      btn.textContent = L.copiedBtn;
      setTimeout(() => (btn.textContent = t().copyBtn), 1500);
    } catch {
      if (typeof window.__AIUSES_COPY__ === "function") {
        $("copyBtn").textContent = L.copyFailBtn;
        setTimeout(() => ($("copyBtn").textContent = t().copyBtn), 1500);
      } else {
        window.prompt(L.copyPrompt, text);
      }
    }
  }

  function setView(view) {
    state.view = view;
    const isUsage = view === "usage";
    $("viewUsageBtn").classList.toggle("active", isUsage);
    $("viewUsageBtn").setAttribute("aria-selected", String(isUsage));
    $("viewModelsBtn").classList.toggle("active", !isUsage);
    $("viewModelsBtn").setAttribute("aria-selected", String(!isUsage));
    $("usagePeriodTabs").classList.toggle("hidden", !isUsage);
    document.querySelectorAll(".usage-only").forEach((el) => el.classList.toggle("hidden", !isUsage));

    loadView();
  }

  function updateToolOptions(tools) {
    const L = t();
    const sel = $("invToolFilter");
    sel.innerHTML =
      `<option value="all">${escapeHtml(L.invToolAll || "All sources")}</option>` +
      tools.map((tool) => `<option value="${escapeHtml(tool)}">${escapeHtml(tool)}</option>`).join("");
    sel.value = tools.includes(state.invTool) ? state.invTool : "all";
    state.invTool = sel.value;
  }

  function statusBadgeClass(st) {
    if (st === "on_disk") return "st-disk";
    if (st === "bundled") return "st-bundled";
    if (st === "manifest_only") return "st-manifest";
    if (st === "used") return "st-used";
    if (st === "used_err") return "st-err";
    if (st === "current" || st === "default") return "st-cur";
    return "st-dim";
  }

  function invStatusLabel(it) {
    const L = t();
    return (L.invStatus && L.invStatus[it.status]) || it.status_label || it.status;
  }

  function renderInventory() {
    const d = state.invData;
    const L = t();
    if (!d || state.view !== "models") return;
    $("statusLine").innerHTML = L.invScan(escapeHtml(d.generated_at), escapeHtml(d.tz_label), d.scan_ms);
    renderWarnings(d);

    const s = d.summary;
    $("invUnique").textContent = fmtInt(s.unique_models);
    $("invMeta").innerHTML = L.invMeta(fmtInt(s.total_entries), fmtInt(d.available_tools.length));
    $("invLocalCount").textContent = fmtInt(s.local_on_disk);
    $("invLocalSub").innerHTML = L.invLocalSub(escapeHtml(s.local_disk_label), fmtInt(s.manifest_only_count));
    $("invUsedCount").textContent = fmtInt(s.used_count);
    $("invUsedSub").textContent = L.invUsedSub(fmtInt(s.failed_count));
    $("invCatalogCount").textContent = fmtInt(s.catalog_count);
    $("invToolsCount").textContent = fmtInt(s.tools_count);

    const q = state.invSearch.trim().toLowerCase();
    const rows = (d.items || []).filter((it) => {
      if (state.invCat === "local" && !(it.category === "local" && it.on_disk)) return false;
      if (state.invCat === "missing" && !(it.category === "local" && !it.on_disk)) return false;
      if (state.invCat === "used" && it.status !== "used") return false;
      if (state.invCat === "failed" && it.status !== "used_err") return false;
      if (state.invCat === "catalog" && it.category !== "catalog") return false;
      if (state.invTool !== "all" && it.tool !== state.invTool) return false;
      if (q) {
        const hay = `${it.id} ${it.name} ${it.tool} ${invStatusLabel(it)} ${it.note} ${it.path}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!rows.length) {
      $("invBody").innerHTML = `<tr><td colspan="7" class="empty-cell">${L.noInvMatches}</td></tr>`;
    } else {
      $("invBody").innerHTML = rows
        .map((it) => {
          let metricHtml = "—";
          if (it.category === "local") {
            metricHtml = it.on_disk ? `<span class="num">${escapeHtml(it.size_label || "—")}</span>` : "—";
          } else if (it.category === "used") {
            metricHtml =
              it.tokens > 0
                ? `<span class="num">${fmtTok(it.tokens)}</span> <span style="color:var(--ink-2);font-size:11px">(<span class="num">${fmtInt(it.calls)}</span>)</span>`
                : `<span class="num">${fmtInt(it.calls)}</span> ${escapeHtml(L.attempt)}`;
          }
          const nameExtra =
            it.name && it.name.toLowerCase() !== it.id.toLowerCase()
              ? `<span class="sess-title">${escapeHtml(it.name)}</span>`
              : "";
          const noteTitle = escapeHtml(it.path ? `${it.note} | ${it.path}` : it.note);
          const noteTxt = escapeHtml(it.note || it.path || "—");
          return `<tr>
            <td><span class="model-id model-id-clip" title="${escapeHtml(it.id)}">${escapeHtml(it.id)}</span>${nameExtra}</td>
            <td><span class="st-badge ${statusBadgeClass(it.status)}">${escapeHtml(invStatusLabel(it))}</span></td>
            <td><bdi>${escapeHtml(it.tool)}</bdi></td>
            <td>${metricHtml}</td>
            <td class="num" style="font-size:11.5px">${escapeHtml(it.price_label && it.price_label !== "—" ? it.price_label : L.unpriced)}</td>
            <td class="num">${escapeHtml(it.last_seen || "—")}</td>
            <td class="note-cell" title="${noteTitle}">${noteTxt}</td>
          </tr>`;
        })
        .join("");
    }

    $("installedToolsGrid").innerHTML = (d.installed_tools || [])
      .map(
        (tool) => `<div class="tool-chip" title="${escapeHtml(tool.path)}">
          <div class="tool-chip-name"><bdi>${escapeHtml(tool.name)}</bdi></div>
          <div class="tool-chip-meta">${escapeHtml(L.toolLastMod)} <span class="num">${escapeHtml(tool.updated || "—")}</span></div>
        </div>`
      )
      .join("");
  }

  function setupEvents() {
    $("viewUsageBtn").addEventListener("click", () => setView("usage"));
    $("viewModelsBtn").addEventListener("click", () => setView("models"));

    document.querySelectorAll(".inv-tab").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.cat === state.invCat));
      btn.addEventListener("click", () => {
        document.querySelectorAll(".inv-tab").forEach((b) => {
          b.classList.toggle("active", b === btn);
          b.setAttribute("aria-pressed", String(b === btn));
        });
        state.invCat = btn.dataset.cat;
        renderInventory();
      });
    });
    $("invToolFilter").addEventListener("change", (e) => {
      state.invTool = e.target.value;
      renderInventory();
    });
    $("invSearch").addEventListener("input", (e) => {
      state.invSearch = e.target.value;
      renderInventory();
    });
    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((b) => {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        state.period = btn.dataset.period;
        state.sessionLimit = SESSION_PAGE;
        loadView();
      });
    });

    $("providerSelect").addEventListener("change", (e) => {
      state.provider = e.target.value;
      state.sessionLimit = SESSION_PAGE;
      loadView(true);
    });

    document.querySelectorAll(".prov-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pv = btn.dataset.provider || "all";
        if (state.provider === pv) return;
        state.provider = pv;
        $("providerSelect").value = pv;
        state.sessionLimit = SESSION_PAGE;
        loadView(true);
      });
    });

    $("modeTotal").addEventListener("click", () => {
      state.mode = "total";
      state.sessionLimit = SESSION_PAGE;
      $("modeTotal").classList.add("active");
      $("modeFresh").classList.remove("active");
      if (state.data) renderAll();
    });

    $("modeFresh").addEventListener("click", () => {
      state.mode = "fresh";
      state.sessionLimit = SESSION_PAGE;
      $("modeFresh").classList.add("active");
      $("modeTotal").classList.remove("active");
      if (state.data) renderAll();
    });

    $("refreshBtn").addEventListener("click", () => loadView(true));
    $("retryBtn").addEventListener("click", () => loadView(true));
    if ($("langBtn")) $("langBtn").addEventListener("click", () => setLang(state.lang === "ar" ? "en" : "ar"));
    $("themeBtn").addEventListener("click", toggleTheme);
    $("copyBtn").addEventListener("click", copySummary);
    if ($("htmlReportBtn")) $("htmlReportBtn").addEventListener("click", exportHtmlReport);

    $("autoRefresh").addEventListener("change", (e) => {
      if (state.autoTimer) clearInterval(state.autoTimer);
      state.autoTimer = null;
      const sec = Number(e.target.value);
      if (sec > 0) {
        state.autoTimer = setInterval(() => {
          if (state.view === "usage" && !state.loading) loadView(true);
        }, sec * 1000);
      }
    });

    $("sessionSearch").addEventListener("input", (e) => {
      state.search = e.target.value;
      state.sessionLimit = SESSION_PAGE;
      if (state.data) renderSessions();
    });
    $("moreSessions").addEventListener("click", () => {
      state.sessionLimit += SESSION_PAGE;
      if (state.data) renderSessions();
    });

    document.querySelectorAll("#modelsTable th.sortable").forEach((th) => {
      th.addEventListener("click", () => {
        const col = th.dataset.sort;
        if (state.sortBy === col) {
          state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
        } else {
          state.sortBy = col;
          state.sortDir = "desc";
        }
        if (state.data) renderModels();
      });
    });
  }

  initLang();
  initTheme();
  setupEvents();
  window.__AIUSES_SET_VIEW__ = setView;
  window.__AIUSES_SET_LANG__ = setLang;
  window.__AIUSES_RENDER_ALL__ = renderAll;
  setView(window.__INITIAL_VIEW__ === "models" ? "models" : "usage");
})();
