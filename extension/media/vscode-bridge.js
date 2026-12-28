(() => {
  "use strict";

  const vscode = acquireVsCodeApi();
  const pending = new Map();
  let seq = 1;

  function callHost(type, payload = {}) {
    return new Promise((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("انتهت مهلة قراءة البيانات."));
      }, 46000);
      pending.set(id, { resolve, reject, timer });
      vscode.postMessage({ type, id, ...payload });
    });
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "apiResponse" && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      if (msg.ok) resolve(msg.data);
      else reject(new Error(msg.error || "خطأ غير معروف"));
      return;
    }
    if (msg.type === "setView" && typeof window.__AIUSES_SET_VIEW__ === "function") {
      window.__AIUSES_SET_VIEW__(msg.view === "models" ? "models" : "usage");
      return;
    }
    if (msg.type === "themeChanged") {
      const dark = msg.theme === "dark";
      document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
      if (typeof window.__AIUSES_RENDER_ALL__ === "function") window.__AIUSES_RENDER_ALL__();
      return;
    }
    if (msg.type === "langChanged" && typeof window.__AIUSES_SET_LANG__ === "function") {
      window.__AIUSES_SET_LANG__(msg.lang === "en" ? "en" : "ar", false);
      return;
    }
    if (msg.type === "forceRefresh") {
      document.getElementById("refreshBtn")?.click();
    }
  });

  // Override fetch for local API routes so Webview communicates via postMessage (zero open ports)
  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input?.url || "";
    if (urlStr.startsWith("/api/stats")) {
      const u = new URL(urlStr, "http://local.invalid");
      const days = Number(u.searchParams.get("days") || "7");
      const provider = u.searchParams.get("provider") || "all";
      const data = await callHost("fetchStats", { days, provider });
      return { ok: true, status: 200, json: async () => data };
    }
    if (urlStr.startsWith("/api/models")) {
      const data = await callHost("fetchModels");
      return { ok: true, status: 200, json: async () => data };
    }
    if (origFetch) return origFetch(input, init);
    throw new Error("Unsupported fetch URL: " + urlStr);
  };

  // Native VS Code clipboard & HTML report save support
  window.__AIUSES_COPY__ = async (text) => {
    await callHost("copyText", { text: String(text || "") });
  };
  window.__AIUSES_EXPORT_HTML__ = async (html, filename) => {
    await callHost("exportHtml", { html: String(html || ""), filename: String(filename || "ai-usage-report.html") });
  };

  // Route CSV export anchor clicks to native VS Code Save Dialog
  document.addEventListener("click", (ev) => {
    const a = ev.target?.closest?.("#csvLink");
    if (!a) return;
    ev.preventDefault();
    const href = a.getAttribute("href");
    if (!href || a.getAttribute("aria-disabled") === "true") return;
    const { searchParams } = new URL(href, "http://local.invalid");
    vscode.postMessage({
      type: "exportCsv",
      days: Number(searchParams.get("days")),
      provider: searchParams.get("provider"),
      period: searchParams.get("period"),
    });
  });
})();
