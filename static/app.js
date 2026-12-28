(() => {
  "use strict";

  const WD_AR = {
    Sun: "الأحد",
    Mon: "الإثنين",
    Tue: "الثلاثاء",
    Wed: "الأربعاء",
    Thu: "الخميس",
    Fri: "الجمعة",
    Sat: "السبت",
  };

  const SRC_AR = {
    "antigravity-t3": "Antigravity (T3 Code)",
    "antigravity-desktop": "Antigravity (سطح المكتب)",
    "antigravity-ide": "Antigravity IDE",
    "antigravity-cli": "Antigravity CLI",
    "antigravity-acp": "Antigravity ACP",
    "codex-sessions": "Codex",
    "codex-archived": "Codex (مؤرشف)",
  };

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

  const state = {
    view: "usage", // 'usage' | 'models'
    period: "week",
    provider: "all",
    mode: "total", // 'total' | 'fresh'
    sortBy: "share",
    sortDir: "desc",
    search: "",
    autoTimer: null,
    data: null,
    loadedDays: 0,
    loadedProvider: "",
    invData: null,
    invCat: "all",
    invTool: "all",
    invSearch: "",
  };

  const $ = (id) => document.getElementById(id);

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

  function fmtUsd(v) {
    return "$" + Number(v || 0).toFixed(2);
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
    if (!d) return "";
    if (state.period === "today") return `اليوم (${d.today})`;
    if (state.period === "yesterday") return `أمس (${d.yesterday})`;
    if (state.period === "week") return `آخر 7 أيام (${d.week_start} – ${d.today})`;
    return `آخر ${d.window_days} يوم (${d.window_start} – ${d.today})`;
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

  function initTheme() {
    if (window.__VSCODE_THEME__) {
      const dark = window.__VSCODE_THEME__ === "dark";
      document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
      $("themeBtn").textContent = dark ? "الوضع الفاتح" : "الوضع الداكن";
      return;
    }
    const saved = safeGetStorage("aiuses_theme");
    const dark = saved ? saved === "dark" : false;
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    $("themeBtn").textContent = dark ? "الوضع الفاتح" : "الوضع الداكن";
  }

  function toggleTheme() {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const next = isDark ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    safeSetStorage("aiuses_theme", next);
    $("themeBtn").textContent = next === "dark" ? "الوضع الفاتح" : "الوضع الداكن";
    if (state.data) renderAll();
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

  async function fetchStats(force = false) {
    const needDays = PERIOD_TO_DAYS[state.period] || 7;
    if (!force && state.data && state.loadedDays === needDays && state.loadedProvider === state.provider) {
      renderAll();
      return;
    }

    const btn = $("refreshBtn");
    btn.classList.add("is-loading");
    $("errorBanner").classList.add("hidden");

    try {
      const url = `/api/stats?days=${needDays}&provider=${encodeURIComponent(state.provider)}`;
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error);

      state.data = json;
      state.loadedDays = needDays;
      state.loadedProvider = state.provider;
      $("csvLink").href = `/api/export.csv?days=${needDays}&provider=${encodeURIComponent(state.provider)}`;
      renderAll();
    } catch (err) {
      const hint = window.__VSCODE_THEME__
        ? `تعذّر تحديث البيانات داخل الإضافة (${err.message}).`
        : `تعذّر تحديث البيانات من الخادم المحلي (${err.message}). تأكد أن server.py يعمل ثم أعد المحاولة.`;
      $("errorText").textContent = hint;
      $("errorBanner").classList.remove("hidden");
      $("statusLine").textContent = window.__VSCODE_THEME__ ? "تعذّر التحديث" : "انقطع الاتصال بالخادم";
    } finally {
      btn.classList.remove("is-loading");
    }
  }

  function renderStatus() {
    const d = state.data;
    $("statusLine").innerHTML = `آخر فحص <span class="num">${escapeHtml(d.generated_at)}</span> (<span class="num">${escapeHtml(d.tz_label)}</span>) — <span class="num">${d.scan_ms}ms</span>`;
    const warnEl = $("warnBanner");
    if (d.warnings && d.warnings.length) {
      warnEl.textContent = `تم تخطّي ${d.warnings.length} ملف أثناء القراءة: ${d.warnings[0]}`;
      warnEl.classList.remove("hidden");
    } else {
      warnEl.classList.add("hidden");
    }

    $("sourcesHealth").innerHTML = (d.sources_status || [])
      .map(
        (s) =>
          `<span><span class="src-dot ${s.available ? "" : "off"}"></span><bdi>${escapeHtml(SRC_AR[s.label] || s.label)}</bdi> (<span class="num">${s.files}</span>)</span>`
      )
      .join("");
  }

  function renderLedger() {
    const d = state.data;
    const pKey = PERIOD_TO_KEY[state.period];
    const p = d.periods[pKey];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const modeLbl = state.mode === "total" ? "شامل الكاش" : "جديد + إخراج فقط";

    $("heroLabel").textContent = `${periodTitle()} — ${modeLbl}`;
    $("heroValue").textContent = fmtTok(p[k]);
    $("heroUnit").textContent = "توكن";

    const deltaEl = $("heroDelta");
    if (state.period === "today" && d.periods.yesterday[k] > 0) {
      const pct = ((d.periods.today[k] - d.periods.yesterday[k]) / d.periods.yesterday[k]) * 100;
      deltaEl.textContent = `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% عن أمس`;
      deltaEl.className = `delta num ${pct > 0 ? "up" : ""}`;
      deltaEl.classList.remove("hidden");
    } else {
      deltaEl.classList.add("hidden");
    }

    const rateHr = p[k] / Math.max(1, p.active_hours);
    const divisor = state.period === "week" ? 7 : state.period === "month" ? 30 : state.period === "quarter" ? 90 : 1;
    const ratePart =
      divisor > 1
        ? `متوسط <span class="num">${fmtTok(p[k] / divisor)}</span> يومياً (${p.active_days} يوم نشط)`
        : `المعدل <span class="num">${fmtTok(rateHr)}</span> في الساعة (${p.active_hours} س نشطة)`;
    $("heroMeta").innerHTML = `${fmtInt(p.calls)} استدعاء عبر ${fmtInt(p.sessions)} جلسة — ${ratePart}`;

    const t = d.periods.today;
    const y = d.periods.yesterday;
    $("kpiToday").textContent = fmtTok(t[k]);
    $("kpiTodaySub").innerHTML = `<span class="num">${fmtInt(t.calls)}</span> طلب — <span class="num">${fmtTok(t[k] / Math.max(1, t.active_hours))}</span> / ساعة`;

    $("kpiYesterday").textContent = fmtTok(y[k]);
    $("kpiYesterdaySub").innerHTML = `<span class="num">${fmtInt(y.calls)}</span> طلب — <span class="num">${fmtTok(y[k] / Math.max(1, y.active_hours))}</span> / ساعة`;

    $("kpiCache").textContent = `${p.cache_hit_pct.toFixed(1)}%`;
    $("kpiCacheSub").innerHTML = `توفير ≈ <span class="num">${fmtUsd(p.savings_usd)}</span>`;

    $("kpiCost").textContent = fmtUsd(p.cost_usd);
    $("kpiCostSub").innerHTML =
      p.unpriced_calls > 0 ? `<span class="num">${p.unpriced_calls}</span> طلب غير مسعّر` : "كل النماذج مسعّرة";
  }

  function renderDailyChart() {
    const d = state.data;
    const days = d.daily || [];
    const svg = $("dailySvg");
    const W = 1000,
      H = 250,
      padL = 56,
      padR = 16,
      padT = 26,
      padB = 40;
    const cw = W - padL - padR;
    const ch = H - padT - padB;

    const totK = state.mode === "total" ? "total_all" : "fresh_io";
    const agK = state.mode === "total" ? "ag_total" : "ag_fresh";
    const cxK = state.mode === "total" ? "cx_total" : "cx_fresh";

    $("dailyTitle").textContent = `الاستهلاك اليومي (${d.window_start} – ${d.today})`;
    $("dailySub").textContent = state.mode === "total" ? "إجمالي التوكنز شامل الكاش" : "الإدخال الجديد والإخراج فقط (بدون الكاش)";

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
      const agV = row[agK];
      const cxV = row[cxK];
      const totV = agV + cxV;
      const op = idx >= weekStartIdx ? 1 : 0.72;

      const agH = (agV / maxV) * ch;
      const cxH = (cxV / maxV) * ch;
      const agY = padT + ch - agH;
      const cxY = agY - cxH;

      if (agV > 0) {
        s += `<rect x="${bx}" y="${agY}" width="${barW}" height="${Math.max(1.5, agH)}" rx="${cxV > 0 ? 0 : 3}" fill="${cAg}" opacity="${op}"/>`;
      }
      if (cxV > 0) {
        s += `<rect x="${bx}" y="${cxY}" width="${barW}" height="${Math.max(1.5, cxH)}" rx="3" fill="${cCx}" opacity="${op}"/>`;
      }

      if (totV > 0 && (days.length <= 14 || totV >= maxV * 0.42 || idx === days.length - 1)) {
        const topY = Math.min(agY, cxV > 0 ? cxY : agY) - 6;
        s += `<text x="${cx}" y="${topY}" text-anchor="middle" direction="ltr" font-size="10.5" font-weight="600" fill="${cInk}" class="num">${fmtTok(totV)}</text>`;
      } else if (totV === 0 && days.length <= 10) {
        s += `<text x="${cx}" y="${padT + ch - 5}" text-anchor="middle" font-size="10" fill="${cMuted}">—</text>`;
      }

      if (idx % labelEvery === 0 || idx === days.length - 1) {
        const isLast = idx === days.length - 1;
        s += `<text x="${cx}" y="${H - 18}" text-anchor="middle" font-size="10.5" font-weight="${isLast ? 700 : 500}" fill="${isLast ? cInk : cMuted}" class="num">${row.day.slice(5)}</text>`;
        if (days.length <= 10) {
          s += `<text x="${cx}" y="${H - 4}" text-anchor="middle" font-size="10" fill="${cMuted}">${WD_AR[row.wd] || row.wd}</text>`;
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
          `<div class="tt-head">${WD_AR[row.wd] || row.wd} <span class="num">${row.day}</span></div>
           <div class="tt-row"><span>الإجمالي</span><span class="num">${fmtTok(row.total_all)}</span></div>
           <div class="tt-row"><span>جديد + إخراج</span><span class="num">${fmtTok(row.fresh_io)}</span></div>
           <div class="tt-row"><span>Antigravity</span><span class="num">${fmtTok(row[agK])}</span></div>
           <div class="tt-row"><span>Codex</span><span class="num">${fmtTok(row[cxK])}</span></div>
           <div class="tt-row"><span>الطلبات</span><span class="num">${fmtInt(row.calls)}</span></div>
           <div class="tt-row"><span>الكاش</span><span class="num">${row.cache_hit_pct.toFixed(1)}%</span></div>
           <div class="tt-row"><span>التكلفة*</span><span class="num">${fmtUsd(row.cost_usd)}</span></div>`
        );
      });
      el.addEventListener("mouseleave", hideTT);
    });
  }

  function renderHourlyChart() {
    const d = state.data;
    const hT = d.hourly[d.today] || [];
    const hY = d.hourly[d.yesterday] || [];
    const k = state.mode === "total" ? "total" : "fresh";
    const svg = $("hourlySvg");
    const W = 640,
      H = 210,
      padL = 48,
      padR = 12,
      padT = 16,
      padB = 26;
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
          `<div class="tt-head">الساعة <span class="num">${String(h).padStart(2, "0")}:00</span></div>
           <div class="tt-row"><span>اليوم</span><span class="num">${fmtTok(a[k])} (${a.calls})</span></div>
           <div class="tt-row"><span>أمس</span><span class="num">${fmtTok(b[k])} (${b.calls})</span></div>`
        );
      });
      el.addEventListener("mouseleave", hideTT);
    });
  }

  function renderSources() {
    const pKey = PERIOD_TO_KEY[state.period];
    const p = state.data.periods[pKey];
    const rows = state.data.sources[pKey] || [];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const denom = Math.max(1, p[k]);
    $("sourcesSub").textContent = periodTitle();

    if (!rows.length) {
      $("sourcesList").innerHTML = `<div class="empty-cell">لا توجد بيانات مسجّلة في هذه الفترة.</div>`;
    } else {
      $("sourcesList").innerHTML = rows
        .map((r) => {
          const pct = (r[k] / denom) * 100;
          const color = r.source.startsWith("codex") ? "var(--cx)" : "var(--ag)";
          return `<div class="src-item">
            <div class="src-top">
              <span>${escapeHtml(SRC_AR[r.source] || r.source)}</span>
              <span class="num">${fmtTok(r[k])} (${pct.toFixed(1)}%)</span>
            </div>
            <div class="src-bar"><span style="width:${Math.min(100, pct)}%;background:${color}"></span></div>
            <div class="src-meta">
              <span><span class="num">${fmtInt(r.sessions)}</span> جلسة / <span class="num">${fmtInt(r.calls)}</span> طلب</span>
              <span class="num">${fmtUsd(r.cost_usd)}</span>
            </div>
          </div>`;
        })
        .join("");
    }

    $("outputBreakdown").innerHTML = `
      <div class="meter-row"><span>إدخال جديد (غير مخبّأ)</span><strong class="num">${fmtTok(p.uncached)}</strong></div>
      <div class="meter-row"><span>إدخال من الكاش</span><strong class="num">${fmtTok(p.cached)}</strong></div>
      <div class="meter-row"><span>الإخراج الكلي</span><strong class="num">${fmtTok(p.output)}</strong></div>
      <div class="meter-row"><span>منه توكنز التفكير</span><strong class="num">${fmtTok(p.reasoning)} (${p.reas_pct.toFixed(1)}%)</strong></div>
    `;
  }

  function renderHeatmap() {
    const d = state.data;
    const days = d.daily || [];
    const k = state.mode === "total" ? "total_all" : "fresh_io";
    const maxV = Math.max(1, ...days.map((x) => x[k]));
    $("heatmapSub").textContent = `${d.window_start} – ${d.today} (${days.length} يوم)`;

    $("heatmapGrid").innerHTML = days
      .map((row) => {
        const v = row[k];
        let lvl = 0;
        if (v > 0) {
          const ratio = v / maxV;
          lvl = ratio > 0.72 ? 4 : ratio > 0.42 ? 3 : ratio > 0.16 ? 2 : 1;
        }
        const cls = row.day === d.today ? "heat-cell is-today" : "heat-cell";
        return `<div class="${cls} hc-${lvl}" data-day="${row.day}" data-v="${v}" data-c="${row.calls}" data-cost="${row.cost_usd}" title="${row.day}"></div>`;
      })
      .join("");

    $("heatmapGrid")
      .querySelectorAll(".heat-cell")
      .forEach((el) => {
        el.addEventListener("mousemove", (ev) => {
          showTT(
            ev,
            `<div class="tt-head"><span class="num">${el.dataset.day}</span></div>
             <div class="tt-row"><span>الاستهلاك</span><span class="num">${fmtTok(+el.dataset.v)}</span></div>
             <div class="tt-row"><span>الطلبات</span><span class="num">${fmtInt(+el.dataset.c)}</span></div>
             <div class="tt-row"><span>التكلفة*</span><span class="num">${fmtUsd(+el.dataset.cost)}</span></div>`
          );
        });
        el.addEventListener("mouseleave", hideTT);
      });
  }

  function renderModels() {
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
      const av = state.sortBy === "share" ? a[k] : a[state.sortBy];
      const bv = state.sortBy === "share" ? b[k] : b[state.sortBy];
      return state.sortDir === "asc" ? av - bv : bv - av;
    });

    if (!rows.length) {
      $("modelsBody").innerHTML = `<tr><td colspan="8" class="empty-cell">لا توجد استدعاءات في هذه الفترة.</td></tr>`;
      return;
    }

    $("modelsBody").innerHTML = rows
      .map((m) => {
        const pct = (m[k] / denom) * 100;
        const barCol = m.provider === "antigravity" ? "var(--ag)" : "var(--cx)";
        const tag =
          m.provider === "antigravity"
            ? `<span class="prov-badge prov-ag">Antigravity</span>`
            : `<span class="prov-badge prov-cx">Codex</span>`;
        const costS = m.priced ? `<span class="num">${fmtUsd(m.cost_usd)}</span>` : `<span style="color:var(--ink-2)">غير مسعّر</span>`;
        return `<tr>
          <td><span class="model-id">${escapeHtml(m.model)}</span>${tag}</td>
          <td class="num">${fmtInt(m.calls)}</td>
          <td><span class="num">${pct.toFixed(1)}%</span><span class="share-track"><span class="share-fill" style="width:${Math.min(100, pct)}%;background:${barCol}"></span></span></td>
          <td class="num">${fmtTok(m.uncached)}</td>
          <td class="num">${fmtTok(m.cached)}</td>
          <td class="num">${fmtTok(m.output)} <span style="color:var(--ink-2);font-size:11px">(${fmtTok(m.reasoning)})</span></td>
          <td class="num">${m.cache_hit_pct.toFixed(1)}%</td>
          <td>${costS}</td>
        </tr>`;
      })
      .join("");
  }

  function renderSessions() {
    const pKey = PERIOD_TO_KEY[state.period];
    const allRows = state.data.sessions[pKey] || [];
    const q = state.search.trim().toLowerCase();
    const rows = q
      ? allRows.filter(
          (s) =>
            s.session_full.toLowerCase().includes(q) ||
            (s.title || "").toLowerCase().includes(q) ||
            s.models.some((m) => m.toLowerCase().includes(q)) ||
            (SRC_AR[s.source] || s.source).toLowerCase().includes(q)
        )
      : allRows;

    $("sessionsSub").textContent = `${periodTitle()} — ${fmtInt(rows.length)} من ${fmtInt(allRows.length)} جلسة`;

    if (!rows.length) {
      $("sessionsBody").innerHTML = `<tr><td colspan="9" class="empty-cell">${q ? "لا توجد نتائج مطابقة للبحث." : "لا توجد جلسات في هذه الفترة."}</td></tr>`;
      return;
    }

    $("sessionsBody").innerHTML = rows
      .map((s) => {
        const dt = s.days.length > 1 ? `${s.days[0].slice(5)}–${s.days[s.days.length - 1].slice(5)}` : s.days[0].slice(5);
        const titleHtml = s.title ? `<span class="sess-title" title="${escapeHtml(s.title)}">${escapeHtml(s.title)}</span>` : "";
        const costHtml =
          s.calls > 0 && s.unpriced_calls === s.calls
            ? `<span style="color:var(--ink-2)">غير مسعّر</span>`
            : `<span class="num">${fmtUsd(s.cost_usd)}</span>`;
        return `<tr>
          <td><span class="num">${escapeHtml(s.session)}</span>${titleHtml}</td>
          <td>${escapeHtml(SRC_AR[s.source] || s.source)}</td>
          <td class="num">${escapeHtml(dt)}</td>
          <td class="num" style="font-size:11.5px">${escapeHtml(s.models.join(", "))}</td>
          <td class="num">${fmtInt(s.calls)}</td>
          <td class="num">${fmtTok(s.total_all)}</td>
          <td class="num">${fmtTok(s.fresh_io)}</td>
          <td class="num">${s.cache_hit_pct.toFixed(1)}%</td>
          <td>${costHtml}</td>
        </tr>`;
      })
      .join("");
  }

  function renderAll() {
    if (!state.data) return;
    renderStatus();
    renderLedger();
    renderDailyChart();
    renderHourlyChart();
    renderSources();
    renderHeatmap();
    renderModels();
    renderSessions();
  }

  async function copySummary() {
    const d = state.data;
    if (!d) return;
    const p = d.periods;
    const text = [
      `AiUsesReport (${d.generated_at} ${d.tz_label})`,
      `اليوم (${d.today}): ${fmtTok(p.today.total_all)} إجمالي | ${fmtTok(p.today.fresh_io)} جديد+إخراج | ${p.today.calls} طلب | ≈$${p.today.cost_usd.toFixed(2)}`,
      `أمس (${d.yesterday}): ${fmtTok(p.yesterday.total_all)} إجمالي | ${fmtTok(p.yesterday.fresh_io)} جديد+إخراج | ${p.yesterday.calls} طلب | ≈$${p.yesterday.cost_usd.toFixed(2)}`,
      `آخر 7 أيام: ${fmtTok(p.week.total_all)} إجمالي (متوسط ${fmtTok(p.week.total_all / 7)}/يوم) | كاش ${p.week.cache_hit_pct.toFixed(1)}% | ≈$${p.week.cost_usd.toFixed(2)}`,
    ].join("\n");
    try {
      if (typeof window.__AIUSES_COPY__ === "function") {
        await window.__AIUSES_COPY__(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      const btn = $("copyBtn");
      btn.textContent = "تم النسخ";
      setTimeout(() => (btn.textContent = "نسخ ملخص"), 1500);
    } catch {
      window.prompt("انسخ الملخص:", text);
    }
  }

  function setView(view) {
    state.view = view;
    const isUsage = view === "usage";
    $("viewUsageBtn").classList.toggle("active", isUsage);
    $("viewUsageBtn").setAttribute("aria-selected", String(isUsage));
    $("viewModelsBtn").classList.toggle("active", !isUsage);
    $("viewModelsBtn").setAttribute("aria-selected", String(!isUsage));
    $("usageView").classList.toggle("hidden", !isUsage);
    $("modelsView").classList.toggle("hidden", isUsage);
    $("usagePeriodTabs").classList.toggle("hidden", !isUsage);
    document.querySelectorAll(".usage-only").forEach((el) => el.classList.toggle("hidden", !isUsage));

    if (!isUsage) {
      fetchModels(false);
    } else if (state.data) {
      renderStatus();
    }
  }

  async function fetchModels(force = false) {
    if (!force && state.invData) {
      renderInventory();
      return;
    }
    const btn = $("refreshBtn");
    btn.classList.add("is-loading");
    $("errorBanner").classList.add("hidden");
    try {
      const res = await fetch("/api/models", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(json.error);
      state.invData = json;

      const sel = $("invToolFilter");
      const prev = state.invTool;
      sel.innerHTML =
        `<option value="all">كل المصادر</option>` +
        (json.available_tools || []).map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      sel.value = (json.available_tools || []).includes(prev) ? prev : "all";
      state.invTool = sel.value;

      renderInventory();
    } catch (err) {
      $("errorText").textContent = `تعذّر جرد نماذج الجهاز (${err.message}).`;
      $("errorBanner").classList.remove("hidden");
    } finally {
      btn.classList.remove("is-loading");
    }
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

  function renderInventory() {
    const d = state.invData;
    if (!d) return;
    if (state.view === "models") {
      $("statusLine").innerHTML = `جرد الجهاز <span class="num">${escapeHtml(d.generated_at)}</span> (<span class="num">${escapeHtml(d.tz_label)}</span>) — <span class="num">${d.scan_ms}ms</span>`;
    }

    const s = d.summary;
    $("invUnique").textContent = fmtInt(s.unique_models);
    $("invMeta").innerHTML = `<span class="num">${fmtInt(s.total_entries)}</span> سجل عبر <span class="num">${fmtInt(d.available_tools.length)}</span> مصادر`;
    $("invLocalCount").textContent = fmtInt(s.local_count);
    $("invLocalSub").innerHTML = `<span class="num">${fmtInt(s.local_on_disk)}</span> على القرص (${escapeHtml(s.local_disk_label)})`;
    $("invUsedCount").textContent = fmtInt(s.used_count);
    $("invCatalogCount").textContent = fmtInt(s.catalog_count);
    $("invToolsCount").textContent = fmtInt(s.tools_count);

    const q = state.invSearch.trim().toLowerCase();
    const rows = (d.items || []).filter((it) => {
      if (state.invCat !== "all" && it.category !== state.invCat) return false;
      if (state.invTool !== "all" && it.tool !== state.invTool) return false;
      if (q) {
        const hay = `${it.id} ${it.name} ${it.tool} ${it.status_label} ${it.note} ${it.path}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!rows.length) {
      $("invBody").innerHTML = `<tr><td colspan="7" class="empty-cell">لا توجد نماذج مطابقة للتصفية الحالية.</td></tr>`;
    } else {
      $("invBody").innerHTML = rows
        .map((it) => {
          let metricHtml = "—";
          if (it.category === "local") {
            metricHtml = `<span class="num">${escapeHtml(it.size_label || "—")}</span>`;
          } else if (it.category === "used") {
            metricHtml =
              it.tokens > 0
                ? `<span class="num">${fmtTok(it.tokens)}</span> <span style="color:var(--ink-2);font-size:11px">(<span class="num">${fmtInt(it.calls)}</span>)</span>`
                : `<span class="num">${fmtInt(it.calls)}</span> محاولة`;
          }
          const nameExtra =
            it.name && it.name.toLowerCase() !== it.id.toLowerCase()
              ? `<span class="sess-title">${escapeHtml(it.name)}</span>`
              : "";
          const noteTitle = escapeHtml(it.path ? `${it.note} | ${it.path}` : it.note);
          const noteTxt = escapeHtml(it.note || it.path || "—");
          return `<tr>
            <td><span class="model-id model-id-clip" title="${escapeHtml(it.id)}">${escapeHtml(it.id)}</span>${nameExtra}</td>
            <td><span class="st-badge ${statusBadgeClass(it.status)}">${escapeHtml(it.status_label)}</span></td>
            <td><bdi>${escapeHtml(it.tool)}</bdi></td>
            <td>${metricHtml}</td>
            <td class="num" style="font-size:11.5px">${escapeHtml(it.price_label || "—")}</td>
            <td class="num">${escapeHtml(it.last_seen || "—")}</td>
            <td class="note-cell" title="${noteTitle}">${noteTxt}</td>
          </tr>`;
        })
        .join("");
    }

    $("installedToolsGrid").innerHTML = (d.installed_tools || [])
      .map(
        (t) => `<div class="tool-chip" title="${escapeHtml(t.path)}">
          <div class="tool-chip-name"><bdi>${escapeHtml(t.name)}</bdi></div>
          <div class="tool-chip-meta">آخر تعديل <span class="num">${escapeHtml(t.updated || "—")}</span></div>
        </div>`
      )
      .join("");
  }

  function setupEvents() {
    $("viewUsageBtn").addEventListener("click", () => setView("usage"));
    $("viewModelsBtn").addEventListener("click", () => setView("models"));

    document.querySelectorAll(".inv-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".inv-tab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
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
        fetchStats(false);
      });
    });

    $("providerSelect").addEventListener("change", (e) => {
      state.provider = e.target.value;
      fetchStats(true);
    });

    $("modeTotal").addEventListener("click", () => {
      state.mode = "total";
      $("modeTotal").classList.add("active");
      $("modeFresh").classList.remove("active");
      if (state.data) renderAll();
    });

    $("modeFresh").addEventListener("click", () => {
      state.mode = "fresh";
      $("modeFresh").classList.add("active");
      $("modeTotal").classList.remove("active");
      if (state.data) renderAll();
    });

    $("refreshBtn").addEventListener("click", () => {
      if (state.view === "models") fetchModels(true);
      else fetchStats(true);
    });
    $("retryBtn").addEventListener("click", () => {
      if (state.view === "models") fetchModels(true);
      else fetchStats(true);
    });
    $("themeBtn").addEventListener("click", toggleTheme);
    $("copyBtn").addEventListener("click", copySummary);

    $("autoRefresh").addEventListener("change", (e) => {
      if (state.autoTimer) clearInterval(state.autoTimer);
      state.autoTimer = null;
      const sec = Number(e.target.value);
      if (sec > 0) {
        state.autoTimer = setInterval(() => fetchStats(true), sec * 1000);
      }
    });

    $("sessionSearch").addEventListener("input", (e) => {
      state.search = e.target.value;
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

  initTheme();
  setupEvents();
  window.__AIUSES_SET_VIEW__ = setView;
  window.__AIUSES_RENDER_ALL__ = renderAll;
  fetchStats(true);
  if (window.__INITIAL_VIEW__ === "models") {
    setView("models");
  }
})();
