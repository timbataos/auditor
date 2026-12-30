// Safe page facts for the content script: sanitized URLs and details of a
// picked element. Never reads form values, typed text, cookies or storage.
(function (root) {
  "use strict";

  function sanitizeUrl(raw, opts) {
    const o = opts || {};
    let u;
    try { u = new URL(String(raw)); } catch (_) { return null; }
    if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "javascript:") return u.protocol;
    u.username = "";
    u.password = "";
    if (!o.keepQuery) u.search = "";
    if (!o.keepHash) u.hash = "";
    return u.toString();
  }

  // Mask things that look personal even in visible labels.
  function maskText(text) {
    return String(text)
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
      .replace(/\+?\d[\d \-()]{5,}\d/g, "[number]");
  }

  function clip(text, n) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t;
  }

  const FIELD_SEL = "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']";

  function isField(el) {
    return el.matches(FIELD_SEL) || el.isContentEditable;
  }

  function labelOf(el) {
    const doc = el.ownerDocument;
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const txt = by.split(/\s+/).map((id) => doc.getElementById(id))
        .filter((n) => n && !isField(n) && !n.querySelector(FIELD_SEL)).map((n) => n.textContent).join(" ");
      if (txt.trim()) return txt;
    }
    if (isField(el)) {
      if (el.id) {
        const lab = doc.querySelector(`label[for="${cssEscape(el.id)}"]`);
        if (lab) return textWithoutFields(lab);
      }
      const wrap = el.closest("label");
      if (wrap) return textWithoutFields(wrap);
      return el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "";
    }
    for (const a of ["alt", "title"]) if (el.getAttribute(a)) return el.getAttribute(a);
    if (el.querySelector(FIELD_SEL)) return "";
    return el.innerText || el.textContent || "";
  }

  function textWithoutFields(node) {
    const copy = node.cloneNode(true);
    copy.querySelectorAll(FIELD_SEL).forEach((n) => n.remove());
    return copy.textContent || "";
  }

  function cssEscape(s) {
    return root.CSS && root.CSS.escape ? root.CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  function stableId(id) {
    return id && id.length <= 64 && !/\d{4,}/.test(id) && !/^[0-9a-f-]{16,}$/i.test(id);
  }

  function selectorOf(el) {
    const doc = el.ownerDocument;
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 6; depth++) {
      const tag = node.localName;
      if (node.id && stableId(node.id) && doc.querySelectorAll("#" + cssEscape(node.id)).length === 1) {
        parts.unshift("#" + cssEscape(node.id));
        break;
      }
      const testId = node.getAttribute("data-testid") || node.getAttribute("data-test");
      if (testId && testId.length <= 64) {
        const attr = node.hasAttribute("data-testid") ? "data-testid" : "data-test";
        const sel = `${tag}[${attr}="${testId.replace(/["\\]/g, "\\$&")}"]`;
        if (doc.querySelectorAll(sel).length === 1) { parts.unshift(sel); break; }
      }
      let part = tag;
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.localName === tag);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      if (tag === "body" || tag === "html") break;
      node = parent;
    }
    return parts.join(" > ");
  }

  // Odoo: only these identifiers, each checked, from the address and the open
  // view. Never record names, field values or anything else.
  const ODOO_KEYS = {
    model: /^[a-z_][a-z0-9_.]{1,63}$/, view_type: /^[a-z_]{2,20}$/, action: /^[a-z0-9_.-]{1,64}$/i,
    id: /^\d{1,12}$/, menu_id: /^\d{1,12}$/,
  };

  // A path such as /web is not enough: other sites use it too.
  function isOdoo(doc) {
    return Boolean(doc?.body?.classList?.contains("o_web_client"));
  }

  function odooContext(href, doc) {
    if (!isOdoo(doc)) return null;
    const u = new URL(String(href));
    const params = new URLSearchParams(u.hash.slice(1));
    for (const [k, v] of u.searchParams) if (!params.has(k)) params.set(k, v);
    const out = {};
    for (const [k, re] of Object.entries(ODOO_KEYS)) {
      const v = params.get(k);
      if (v && re.test(v)) out[k] = v;
    }
    const last = u.pathname.startsWith("/odoo/") ? u.pathname.split("/").filter(Boolean).pop() : "";
    if (!out.id && /^\d{1,12}$/.test(last)) out.id = last;
    const view = ["form", "list", "kanban", "calendar", "pivot", "graph"]
      .find((v) => doc?.querySelector?.(`.o_action_manager .o_${v}_view`));
    if (view) out.view_type = view;
    return Object.keys(out).length ? out : null;
  }

  const technical = (v) => (v && /^[A-Za-z0-9_.-]{1,64}$/.test(v) ? v : null);

  // The label of a clicked button, menu item or tab. Other clicks add nothing.
  function clickTarget(node) {
    const b = node?.closest?.('button, [role="button"], [role="menuitem"], [role="tab"], summary');
    if (!b || isField(b) || b.querySelector(FIELD_SEL)) return null;
    // Choosers show the selected value, and clickable cards show record data.
    if (b.matches('[role="combobox"], [aria-haspopup="listbox"]')) return null;
    if (b.localName !== "button" && b.querySelector("div, p, li, tr, h1, h2, h3, h4")) return null;
    const label = clip(maskText(b.getAttribute("aria-label") || b.innerText || b.getAttribute("title") || ""), 60);
    const name = isOdoo(b.ownerDocument) ? technical(b.getAttribute("name")) : null;
    return label || name ? { tag: b.localName, label, ...(name ? { name } : {}) } : null;
  }

  function elementDetails(el) {
    const r = el.getBoundingClientRect();
    const d = {
      tag: el.localName,
      label: clip(maskText(labelOf(el)), 80),
      selector: selectorOf(el),
      bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    };
    const role = el.getAttribute("role");
    if (role) d.role = role.slice(0, 40);
    if (el.localName === "input") d.input_type = (el.getAttribute("type") || "text").toLowerCase().slice(0, 20);
    if (isField(el)) d.is_form_field = true;
    if (isOdoo(el.ownerDocument)) {
      const name = technical(el.closest("button")?.getAttribute("name"));
      if (name) d.name = name;
      const field = technical(el.closest(".o_field_widget[name]")?.getAttribute("name"));
      if (field) d.field = field;
    }
    return d;
  }

  function viewport(win) {
    const w = win || root;
    return { width: w.innerWidth, height: w.innerHeight, device_pixel_ratio: w.devicePixelRatio || 1 };
  }

  function sanitizeError(message, maxLen) {
    // Strip query strings from any URLs inside the message, then mask and clip.
    const noQuery = String(message || "").replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"')]+)[?#][^\s"')]*/gi, "$1");
    return clip(maskText(noQuery), maxLen || 300);
  }

  root.AuditorPageInfo = { odooContext, clickTarget, sanitizeUrl, maskText, elementDetails, selectorOf, labelOf, viewport, sanitizeError, clip };
})(globalThis);
