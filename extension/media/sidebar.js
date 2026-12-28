(() => {
  "use strict";

  const vscode = acquireVsCodeApi();

  function fmtTok(n) {
    const v = Number(n || 0);
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 100e6 ? 1 : 2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 100e3 ? 0 : 1)}K`;
    return String(Math.round(v));
  }
  function fmtCost(period) {
    if (period.calls > 0 && (period.cost_usd == null || period.unpriced_calls >= period.calls)) return "غير متاحة";
    const amount = `<span class="num">≈$${Number(period.cost_usd || 0).toFixed(2)}</span>`;
    return period.unpriced_calls > 0 ? `${amount} (جزئية)` : amount;
  }
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function render(summary, errorMsg) {
    const box = document.getElementById("content");
    if (errorMsg) {
      box.innerHTML = `<div class="card"><div class="err">${esc(errorMsg)}</div></div>`;
      return;
    }
    if (!summary) return;
    const t = summary.periods.today;
    const y = summary.periods.yesterday;
    const w = summary.periods.week;
    const top = summary.top_models_week || [];
    const warnings = summary.warnings || [];
    const warningHtml = warnings.length
      ? `<div class="card" role="status"><strong>تنبيهات الفحص (${warnings.length})</strong>
          ${warnings.slice(0, 3).map((msg) => `<div>${esc(msg)}</div>`).join("")}</div>`
      : "";

    const modelsHtml = top.length
      ? top
          .map(
            (m) =>
              `<div class="m-row"><span class="m-name">${esc(m.model)}</span><span class="num">${fmtTok(m.total_all)}</span></div>`
          )
          .join("")
      : `<div class="lbl">لا يوجد نشاط خلال 7 أيام.</div>`;

    box.innerHTML = `
      ${warningHtml}
      <div class="card">
        <div class="lbl">اليوم (${esc(summary.today)})</div>
        <span class="big num">${fmtTok(t.total_all)}</span>
        <div class="row"><span>جديد + إخراج</span><span class="num">${fmtTok(t.fresh_io)}</span></div>
        <div class="row"><span>الطلبات</span><span class="num">${t.calls}</span></div>
        <div class="row"><span>التكلفة المرجعية</span><span>${fmtCost(t)}</span></div>
      </div>
      <div class="card">
        <div class="row"><span>أمس</span><span class="num">${fmtTok(y.total_all)} (${y.calls})</span></div>
        <div class="row"><span>آخر 7 أيام</span><span class="num">${fmtTok(w.total_all)}</span></div>
        <div class="row"><span>كفاءة الكاش (7 أيام)</span><span class="num">${w.cache_hit_pct.toFixed(1)}%</span></div>
        <div class="row"><span>التكلفة المرجعية (7 أيام)</span><span>${fmtCost(w)}</span></div>
      </div>
      <div class="card">
        <div class="lbl">أكثر النماذج استخداماً (7 أيام)</div>
        <div class="models">${modelsHtml}</div>
      </div>
      <div class="meta">آخر فحص <span class="num">${esc(summary.generated_at.slice(11, 16))}</span> · <span class="num">${summary.scan_ms}ms</span></div>
    `;
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg && msg.type === "summary") {
      render(msg.summary, msg.error);
    }
  });

  document.getElementById("openDashBtn").addEventListener("click", () => vscode.postMessage({ type: "openDashboard" }));
  document.getElementById("openModelsBtn").addEventListener("click", () => vscode.postMessage({ type: "openModels" }));
  document.getElementById("refreshBtn").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
  document.getElementById("exportBtn").addEventListener("click", () => vscode.postMessage({ type: "exportCsv" }));

  vscode.postMessage({ type: "ready" });
})();
