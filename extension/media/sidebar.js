(() => {
  "use strict";

  const vscode = acquireVsCodeApi();

  const STR = {
    ar: {
      openDash: "فتح التقرير الكامل",
      openModels: "عرض جميع النماذج",
      refresh: "تحديث الآن",
      exportCsv: "تصدير CSV",
      today: "اليوم",
      freshOut: "جديد + إخراج",
      calls: "الطلبات",
      refCost: "التكلفة المرجعية",
      last5h: "آخر 5 ساعات",
      yesterday: "أمس",
      last7d: "آخر 7 أيام",
      cache7d: "كفاءة الكاش (7 أيام)",
      cost7d: "التكلفة المرجعية (7 أيام)",
      agentSplit: "توزيع الوكلاء (7 أيام)",
      topModels: "أكثر النماذج استخداماً (7 أيام)",
      topProjects: "أكثر المشاريع استهلاكاً (7 أيام)",
      unassigned: "غير محدّد",
      noActivity: "لا يوجد نشاط خلال 7 أيام.",
      warnings: "تنبيهات الفحص",
      lastScan: "آخر فحص",
      unavailable: "غير متاحة",
      partial: "جزئية",
      perHr: "/س",
    },
    en: {
      openDash: "Open Full Dashboard",
      openModels: "Show All Models",
      refresh: "Refresh Now",
      exportCsv: "Export CSV",
      today: "Today",
      freshOut: "Fresh + out",
      calls: "Calls",
      refCost: "Reference cost",
      last5h: "Last 5 hours",
      yesterday: "Yesterday",
      last7d: "Last 7 days",
      cache7d: "Cache hit (7d)",
      cost7d: "Ref. cost (7d)",
      agentSplit: "Agent split (7d)",
      topModels: "Top models (7d)",
      topProjects: "Top projects (7d)",
      unassigned: "Unassigned",
      noActivity: "No activity in the last 7 days.",
      warnings: "Scan warnings",
      lastScan: "Last scan",
      unavailable: "Unavailable",
      partial: "partial",
      perHr: "/hr",
    },
  };

  function fmtTok(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 100e6 ? 1 : 2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 100e3 ? 0 : 1)}K`;
    return String(Math.round(v));
  }
  function fmtCost(period, L) {
    if (period.calls > 0 && (period.cost_usd == null || period.unpriced_calls >= period.calls)) return L.unavailable;
    const amount = `<span class="num">≈$${Number(period.cost_usd || 0).toFixed(2)}</span>`;
    return period.unpriced_calls > 0 ? `${amount} (${L.partial})` : amount;
  }
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function applyChrome(lang) {
    const L = STR[lang] || STR.ar;
    if (document.documentElement) {
      document.documentElement.lang = lang;
      document.documentElement.dir = lang === "en" ? "ltr" : "rtl";
    }
    const setTxt = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    setTxt("openDashBtn", L.openDash);
    setTxt("openModelsBtn", L.openModels);
    setTxt("refreshBtn", L.refresh);
    setTxt("exportBtn", L.exportCsv);
    return L;
  }

  function render(summary, errorMsg, lang = "ar") {
    const safeLang = lang === "en" ? "en" : "ar";
    const L = applyChrome(safeLang);
    const box = document.getElementById("content");
    if (errorMsg) {
      box.innerHTML = `<div class="card"><div class="err">${esc(errorMsg)}</div></div>`;
      return;
    }
    if (!summary) return;
    const t = summary.periods.today;
    const y = summary.periods.yesterday;
    const w = summary.periods.week;
    const b5 = summary.burn_rate?.last_5h;
    const top = summary.top_models_week || [];
    const topProjects = summary.top_projects_week || [];
    const pvWeek = summary.providers_week || {};
    const warnings = summary.warnings || [];
    const warningHtml = warnings.length
      ? `<div class="card" role="status"><strong>${L.warnings} (${warnings.length})</strong>
          ${warnings.slice(0, 3).map((msg) => `<div>${esc(msg)}</div>`).join("")}</div>`
      : "";

    const burnHtml = b5
      ? `<div class="row"><span>${L.last5h}</span><span class="num">${fmtTok(b5.total_all)} (${fmtTok(b5.rate_per_hour_total || 0)}${L.perHr})</span></div>`
      : "";

    const pvRows = [
      ["Antigravity", pvWeek.antigravity?.total_all || 0, "bar-ag"],
      ["Codex", pvWeek.codex?.total_all || 0, "bar-cx"],
      ["Claude Code", pvWeek.claude?.total_all || 0, "bar-cl"],
      ["DeepSeek", pvWeek.deepseek?.total_all || 0, "bar-ds"],
    ];
    const pvSum = Math.max(1, pvRows.reduce((a, [, v]) => a + v, 0));
    const agentsHtml = `<details class="card" open>
          <summary>${L.agentSplit}</summary>
          <div class="models">
            ${pvRows.map(([name, val, cls]) => {
              const pct = val > 0 ? Math.min(100, (val / pvSum) * 100) : 0;
              return `<div><div class="m-row"><span>${name}</span><span class="num">${fmtTok(val)} (${pct.toFixed(0)}%)</span></div><div class="bar"><span class="${cls}" style="width:${pct.toFixed(1)}%"></span></div></div>`;
            }).join("")}
          </div>
        </details>`;

    const modelsHtml = top.length
      ? top
          .map(
            (m) =>
              `<div class="m-row"><span class="m-name">${esc(m.model)}</span><span class="num">${fmtTok(m.total_all)}</span></div>`
          )
          .join("")
      : `<div class="lbl">${L.noActivity}</div>`;

    const projectsHtml = topProjects.length
      ? `<details class="card" open>
          <summary>${L.topProjects}</summary>
          <div class="models">
            ${topProjects.map((pr) => `<div class="m-row"><span class="m-name">${esc(pr.project || L.unassigned)}</span><span class="num">${fmtTok(pr.total_all)}</span></div>`).join("")}
          </div>
        </details>`
      : "";

    box.innerHTML = `
      ${warningHtml}
      <div class="card">
        <div class="lbl">${L.today} (${esc(summary.today)})</div>
        <span class="big num">${fmtTok(t.total_all)}</span>
        <div class="row"><span>${L.freshOut}</span><span class="num">${fmtTok(t.fresh_io)}</span></div>
        <div class="row"><span>${L.calls}</span><span class="num">${t.calls}</span></div>
        <div class="row"><span>${L.refCost}</span><span>${fmtCost(t, L)}</span></div>
        ${burnHtml}
      </div>
      <details class="card" open>
        <summary>${L.last7d}</summary>
        <div class="row"><span>${L.yesterday}</span><span class="num">${fmtTok(y.total_all)} (${y.calls})</span></div>
        <div class="row"><span>${L.last7d}</span><span class="num">${fmtTok(w.total_all)}</span></div>
        <div class="row"><span>${L.cache7d}</span><span class="num">${w.cache_hit_pct.toFixed(1)}%</span></div>
        <div class="row"><span>${L.cost7d}</span><span>${fmtCost(w, L)}</span></div>
      </details>
      ${agentsHtml}
      <details class="card" open>
        <summary>${L.topModels}</summary>
        <div class="models">${modelsHtml}</div>
      </details>
      ${projectsHtml}
      <div class="meta">${L.lastScan} <span class="num">${esc(summary.generated_at.slice(11, 16))}</span> · <span class="num">${summary.scan_ms}ms</span></div>
    `;
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg && msg.type === "summary") {
      render(msg.summary, msg.error, msg.lang);
    }
  });

  document.getElementById("openDashBtn").addEventListener("click", () => vscode.postMessage({ type: "openDashboard" }));
  document.getElementById("openModelsBtn").addEventListener("click", () => vscode.postMessage({ type: "openModels" }));
  document.getElementById("refreshBtn").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
  document.getElementById("exportBtn").addEventListener("click", () => vscode.postMessage({ type: "exportCsv" }));

  vscode.postMessage({ type: "ready" });
})();
