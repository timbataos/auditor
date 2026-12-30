// Injected into the page's own JavaScript world ONLY when the user turned
// on "Note page errors". Page script errors are invisible to the content
// script's isolated world, so this forwards them as plain strings. The
// content script cleans, shortens and rate-limits them before logging.
(() => {
  "use strict";
  if (window.__auditorErrorsHooked) return;
  Object.defineProperty(window, "__auditorErrorsHooked", { value: true });
  const fire = (d) => {
    try { document.dispatchEvent(new CustomEvent("auditor:page-error", { detail: JSON.stringify(d) })); } catch (_) { /* ignore */ }
  };
  addEventListener("error", (e) => {
    if (e instanceof ErrorEvent) {
      fire({ k: "script", m: String(e.message || ""), f: String(e.filename || ""), l: Number(e.lineno) || 0 });
    } else if (e.target && e.target !== window && e.target.localName) {
      const t = e.target;
      fire({ k: "resource", tag: String(t.localName), u: String(t.currentSrc || t.src || t.href || "") });
    }
  }, true);
  addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    fire({ k: "promise", m: r && typeof r === "object" && "message" in r ? `${r.name || "Error"}: ${r.message}` : "Unhandled promise rejection" });
  });
})();
