// Page overlay: recording indicator, floating toolbar, drawing layer and
// element picker. Injected only into the tab the user chose to record.
// Reads no form values, typed keys, cookies or storage. Clicks are logged
// as position and button only, and only while recording.
(function () {
  "use strict";
  // Already present: make sure its toolbar is still on the page and stop.
  // An instance left over from a reloaded extension cannot talk to the
  // worker any more, so it is removed and replaced.
  const prev = window.__auditorContent;
  if (prev) {
    if (prev.alive()) { prev.ensure(); return; }
    try { prev.teardown(); } catch (_) { /* orphaned */ }
  }
  const D = globalThis.AuditorDraw;
  const P = globalThis.AuditorPageInfo;

  const st = {
    state: "idle", t0: 0, at: performance.now(), markers: 0,
    tool: null, shapes: [], nextId: 1, current: null, committing: false,
    picking: false, options: { keepQuery: false, keepHash: false, captureErrors: false },
    errorsSent: 0, lastErrors: new Map(), hidden: false,
    color: null, drawnAt: null, drawnUrl: null, movedWarned: false, collapsed: false,
  };

  // --------------------------------------------------------------- DOM
  const host = document.createElement("div");
  host.setAttribute("data-auditor-overlay", "");
  host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
  // Open shadow root so automated tests can reach the toolbar; page scripts
  // cannot drive it because untrusted (script-made) clicks are ignored.
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
<style>
:host{all:initial}
*{box-sizing:border-box;font:13px/1.2 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
canvas{position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none}
canvas.on{pointer-events:auto;cursor:crosshair}
.hl{position:fixed;border:2px dashed #0a84ff;background:rgba(10,132,255,.08);pointer-events:none;display:none;border-radius:3px}
.bar{position:fixed;top:12px;right:12px;display:flex;align-items:center;gap:4px;padding:4px;border-radius:10px;
  background:rgba(20,30,46,.97);color:#fff;box-shadow:0 4px 18px rgba(0,0,0,.35);pointer-events:auto;user-select:none;max-width:calc(100vw - 24px);flex-wrap:wrap}
.grip{cursor:move;padding:4px 6px;display:flex;align-items:center;gap:6px;border-radius:6px}
.dot{width:10px;height:10px;border-radius:50%;background:#ff3b30;box-shadow:0 0 0 0 rgba(255,59,48,.7);animation:pulse 1.6s infinite}
.paused .dot{background:#ffcc00;animation:none}
@keyframes pulse{70%{box-shadow:0 0 0 7px rgba(255,59,48,0)}}
@media (prefers-reduced-motion:reduce){.dot{animation:none}}
.time{font-variant-numeric:tabular-nums;min-width:4.2em}
button{appearance:none;border:0;border-radius:6px;background:#34445b;color:#fff;padding:6px 8px;cursor:pointer;min-height:28px}
button:hover{background:#455a76}button:focus-visible{outline:2px solid #64d2ff;outline-offset:1px}
button[aria-pressed="true"]{background:#0a84ff}
button[data-tool][aria-pressed="true"]{background:#e0103f;box-shadow:0 0 0 2px #fff inset}
button.pause.on{background:#e0103f}
.count{font-variant-numeric:tabular-nums;opacity:.85;min-width:2em}
.chip{padding:2px 6px;border-radius:99px;border:1px solid #55555c;font-size:11px;white-space:nowrap}
.chip.bad{background:#ffcc00;border-color:#ffcc00;color:#000;font-weight:600}
.editing{display:none;gap:4px}.drawing .editing{display:contents}
button:disabled{opacity:.5;cursor:progress}
button.stop{background:#c4002f}button.stop:hover{background:#e0103f}
.tools{display:flex;gap:4px}
.sep{width:1px;height:20px;background:#55555c;margin:0 2px}
.colors{display:flex;gap:2px;align-items:center}
button[data-color]{width:24px;min-height:24px;padding:0;border-radius:50%;background:var(--c);border:2px solid transparent}
button[data-color]:hover{background:var(--c)}button[data-color][aria-pressed="true"]{background:var(--c);border-color:#fff}
.collapsed .extra{display:none}
.toast{position:fixed;top:60px;right:12px;background:rgba(20,30,46,.97);color:#fff;padding:6px 10px;border-radius:8px;display:none;pointer-events:none;max-width:320px}
.toast.err{background:#c4002f}.toast button{margin-left:8px;pointer-events:auto}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
</style>
<canvas aria-hidden="true"></canvas>
<div class="hl" aria-hidden="true"></div>
<div class="bar" role="toolbar" aria-label="Auditor recording controls">
  <div class="grip" title="Drag to move"><span class="dot" aria-hidden="true"></span><span class="time" aria-live="off">0:00:00</span><span class="count" title="Markers saved">#0</span><span class="sr state-text">Recording</span></div>
  <span class="chip mic" role="status" title="Microphone">Mic</span>
  <button data-a="mark" title="Place a numbered marker now">Mark</button>
  <button data-a="pick" class="extra" title="Pick a page element, then place a marker on it" aria-pressed="false">Element</button>
  <span class="sep extra" aria-hidden="true"></span>
  <span class="tools extra" role="group" aria-label="Drawing tools. Click a tool, draw and talk, then click it again to save the marker.">
    <button data-tool="pen" aria-pressed="false" title="Draw freehand. Click again to save a marker (key 1 while drawing)">Draw</button>
    <button data-tool="arrow" aria-pressed="false" title="Draw an arrow. Click again to save a marker (key 2 while drawing)">Arrow</button>
    <button data-tool="circle" aria-pressed="false" title="Draw a circle. Click again to save a marker (key 3 while drawing)">Circle</button>
    <button data-tool="highlight" aria-pressed="false" title="Highlight an area. Click again to save a marker (key 4 while drawing)">Highlight</button>
  </span>
  <span class="editing">
    <span class="colors" role="group" aria-label="Drawing colour">
      <button data-color="#ff2d55" style="--c:#ff2d55" aria-label="Red" aria-pressed="false"></button>
      <button data-color="#ffd60a" style="--c:#ffd60a" aria-label="Yellow" aria-pressed="false"></button>
      <button data-color="#0a84ff" style="--c:#0a84ff" aria-label="Blue" aria-pressed="false"></button>
      <button data-color="#30d158" style="--c:#30d158" aria-label="Green" aria-pressed="false"></button>
    </span>
    <button data-a="undo" title="Undo the last shape (Z or Ctrl+Z)">Undo</button>
    <button data-a="clear" title="Remove the drawing and keep the tool on (Delete)">Clear</button></span>
  <span class="sep" aria-hidden="true"></span>
  <button data-a="pause" class="pause" title="Pause or resume">Pause</button>
  <button data-a="stop" class="stop" title="Stop recording">Stop</button>
  <button data-a="collapse" aria-expanded="true" aria-label="Show fewer buttons" title="Show fewer buttons">‹</button>
</div>
<div class="toast" role="status" aria-live="polite"></div>`;
  const $ = (s) => root.querySelector(s);
  const canvas = $("canvas");
  const ctx = canvas.getContext("2d");
  const bar = $(".bar");
  const hl = $(".hl");
  const toast = $(".toast");
  const timeEl = $(".time");
  document.documentElement.appendChild(host);

  function send(msg) {
    try {
      return chrome.runtime.sendMessage({ to: "background", ...msg }).catch(() => undefined);
    } catch (_) {
      // The extension was reloaded: this copy is orphaned.
      flash("Auditor was reloaded. Reload this page to use the toolbar.", { error: true });
      return Promise.resolve({ ok: false, error: "Auditor was reloaded. Reload this page." });
    }
  }

  // ------------------------------------------------------------ canvas
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    redraw();
  }
  function redraw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const all = st.current ? [...st.shapes, st.current] : st.shapes;
    for (const s of all) {
      if (s.kind !== "pen" && s.points.length < 2) continue;
      D.drawShape(ctx, s, dpr);
    }
  }
  function onResize() { resize(); if (st.barPos) moveBar(st.barPos.x, st.barPos.y); }
  addEventListener("resize", onResize);

  function point(e) { return [e.clientX, e.clientY]; }
  canvas.addEventListener("pointerdown", (e) => {
    if (!st.tool || st.committing || e.button !== 0 || !e.isTrusted) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    // Before the first stroke is visible: have the recorder keep the picture.
    if (!st.shapes.length) { st.drawnAt = pageKey(); st.drawnUrl = pageFacts().url; st.movedWarned = false; send({ cmd: "draft-begin" }); }
    st.current = { kind: st.tool, points: [point(e)], color: colorFor(st.tool), width: 4 };
    redraw();
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!st.current) return;
    const p = point(e);
    if (st.current.kind === "pen") st.current.points.push(p);
    else st.current.points = [st.current.points[0], p];
    redraw();
  });
  const endStroke = () => {
    if (!st.current) return;
    const c = st.current;
    st.current = null;
    const shape = D.makeShape(c.kind, c.points, st.nextId, c.color);
    if (shape) {
      st.nextId++;
      st.shapes.push(shape);
      send({ cmd: "annotation", type: "annotation_add", fields: { shape } });
      sendDraft();
    }
    redraw();
  };
  canvas.addEventListener("pointerup", endStroke);
  // While drawing, mouse events on the layer stop here, so page handlers
  // (other than window/document capture listeners) never see them.
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "contextmenu", "auxclick"]) {
    host.addEventListener(type, (e) => { if (st.tool || ourEvent(e)) e.stopPropagation(); });
  }
  canvas.addEventListener("pointercancel", endStroke);

  function pending() { return st.shapes.length > 0 || Boolean(st.current); }
  function colorFor(tool) { return st.color || (tool === "highlight" ? D.HIGHLIGHT_COLOR : D.DEFAULT_COLOR); }
  function sendDraft() { send({ cmd: "draft", shapes: st.shapes, page: pageFacts() }); }
  function pageKey() { return location.origin + location.pathname + location.hash; }
  // The mouse wheel would move the page out from under the drawing.
  canvas.addEventListener("wheel", (e) => {
    if (!pending()) return;
    e.preventDefault();
    flash("Save or clear your drawing before you scroll.");
  }, { passive: false });
  // Single-page apps change the page without reloading it. The drawing stays
  // (as in 1.2), but the user is told once and the marker records both pages.
  function noteIfMoved() {
    if (st.movedWarned || !pending() || st.drawnAt === null || pageKey() === st.drawnAt) return;
    st.movedWarned = true;
    flash("The page changed under your drawing. Check it before you save.", { error: true });
  }
  function render() {
    canvas.classList.toggle("on", Boolean(st.tool) && !st.committing);
    bar.classList.toggle("drawing", Boolean(st.tool));
    root.querySelectorAll("[data-tool]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tool === st.tool)));
    root.querySelectorAll("[data-color]").forEach((b) => b.setAttribute("aria-pressed", String(Boolean(st.tool) && b.dataset.color === colorFor(st.tool))));
    root.querySelectorAll("button").forEach((b) => { b.disabled = st.committing && b.dataset.a !== "stop"; });
    bar.classList.toggle("collapsed", st.collapsed && !st.tool);
    const c = $('[data-a="collapse"]');
    c.textContent = st.collapsed ? "›" : "‹";
    c.setAttribute("aria-expanded", String(!st.collapsed));
    c.setAttribute("aria-label", st.collapsed ? "Show all buttons" : "Show fewer buttons");
    c.title = c.getAttribute("aria-label");
    $('[data-a="pick"]').setAttribute("aria-pressed", String(st.picking));
    $(".count").textContent = "#" + st.markers;
  }
  // Switch tools. Clicking the active tool again saves the drawing as a
  // marker and turns the tool off. Switching to another tool saves a
  // non-empty drawing first. An empty drawing never makes a marker.
  async function selectTool(tool) {
    if (st.committing) return { ok: false, error: "A marker is being saved. Wait a moment." };
    if (st.state === "paused" && !st.tool) {
      flash("Resume the recording to draw.", { error: true });
      return { ok: false, error: "Recording is paused. Resume to draw." };
    }
    if (st.current) endStroke();
    const was = st.tool;
    if (was && pending()) {
      const r = await doMark(null);
      if (!r.ok) return r;
    }
    st.tool = was === tool ? null : tool;
    if (st.tool) setPicking(false);
    render();
    send({ cmd: "annotation", type: "draw_mode", fields: { on: Boolean(st.tool), tool: st.tool || was } });
    flash(st.tool ? "Draw and talk. Click the tool again or press Enter to save." : "Drawing off");
    return { ok: true, tool: st.tool, markers: st.markers };
  }
  // The only way a marker is made from the page. Drawings are cleared only
  // after the recorder confirms the screenshots are saved.
  async function doMark(element) {
    if (st.committing) return { ok: false, error: "A marker is being saved. Wait a moment." };
    if (st.current) endStroke();
    const had = pending();
    st.committing = true;
    render();
    let r;
    try { r = await send({ cmd: "mark", element: element || null }); } finally { st.committing = false; }
    if (r && r.ok && r.saved !== false) {
      st.markers = Math.max(st.markers, r.id || 0);
      if (had) { st.shapes = []; st.current = null; st.tool = null; redraw(); }
      render();
      return { ok: true, id: r.id };
    }
    render();
    const error = (r && r.error) || "The recorder did not answer.";
    flash(had ? `Marker not saved: ${error} Your drawing is kept.` : `Marker not saved: ${error}`, { error: true, retry: had });
    return { ok: false, error };
  }
  function undo() {
    if (st.shapes.pop()) { send({ cmd: "annotation", type: "annotation_undo" }); sendDraft(); redraw(); }
  }
  function clearShapes() {
    if (st.shapes.length) { st.shapes = []; send({ cmd: "annotation", type: "annotation_clear" }); sendDraft(); redraw(); }
  }

  // ------------------------------------------------------- element pick
  function ourEvent(e) { return e.composedPath().includes(host); }
  function setPicking(on) {
    st.picking = on;
    if (on && st.tool && pending()) { st.picking = false; flash("Save or clear your drawing first."); return; }
    if (on) st.tool = null;
    render();
    hl.style.display = "none";
    if (on) flash("Click the element to mark. Esc cancels.");
  }
  function onPickMove(e) {
    if (!st.picking || ourEvent(e)) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el === host) { hl.style.display = "none"; return; }
    const r = el.getBoundingClientRect();
    Object.assign(hl.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  }
  function onPickClick(e) {
    if (!st.picking || ourEvent(e) || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const el = document.elementFromPoint(e.clientX, e.clientY);
    setPicking(false);
    if (el && el !== host) doMark(P.elementDetails(el));
  }
  addEventListener("pointermove", onPickMove, true);
  addEventListener("click", onPickClick, true);

  // --------------------------------------------------------- page facts
  function pageFacts() {
    const odoo = P.odooContext(location.href, document);
    return { url: P.sanitizeUrl(location.href, st.options), viewport: P.viewport(window), ...(odoo ? { odoo } : {}) };
  }
  function markerPage() {
    const page = pageFacts();
    if (st.shapes.length && st.drawnUrl && st.drawnUrl !== page.url) page.drawn_on = st.drawnUrl;
    return page;
  }

  // -------------------------------------------------------------- clicks
  function onClick(e) {
    if (st.state !== "recording" || st.picking || ourEvent(e) || !e.isTrusted) return;
    const button = e.type === "contextmenu" ? "right" : e.button === 1 ? "middle" : "left";
    send({ cmd: "click", x: Math.round(e.clientX), y: Math.round(e.clientY), button,
           target: P.clickTarget(e.target) });
  }
  addEventListener("click", onClick, true);
  addEventListener("auxclick", (e) => { if (e.button === 1) onClick(e); }, true);
  addEventListener("contextmenu", onClick, true);

  // Keys are looked at only while drawing or picking, to run the tool. They
  // are kept from the page then, and are never logged.
  // By key position: on the Lithuanian layout these keys type ą č ę ė.
  const TOOL_KEYS = { Digit1: "pen", Digit2: "arrow", Digit3: "circle", Digit4: "highlight",
                      Numpad1: "pen", Numpad2: "arrow", Numpad3: "circle", Numpad4: "highlight" };
  function onKey(e) {
    if (!e.isTrusted || !(st.tool || st.picking) || e.isComposing) return;
    // Enter or Space on a focused toolbar button presses that button.
    if (ourEvent(e) && (e.key === "Enter" || e.key === " ")) return;
    let run = null;
    if (e.key === "Escape") {
      run = () => {
        if (st.picking) setPicking(false);
        // Never throw drawings away on a stray Esc.
        else if (pending()) flash("Click the tool again to save, or Clear to discard.");
        else selectTool(st.tool);
      };
    } else if (st.tool && !e.altKey) {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) run = undo;
      else if (!mod && key === "backspace") run = undo;
      else if (!mod && key === "delete") run = clearShapes;
      else if (!mod && !e.shiftKey && key === "enter") run = () => selectTool(st.tool);
      else if (!mod && !e.shiftKey && TOOL_KEYS[e.code]) run = () => { if (TOOL_KEYS[e.code] !== st.tool) selectTool(TOOL_KEYS[e.code]); };
    }
    if (!run) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!st.committing && !e.repeat) run();
  }
  addEventListener("keydown", onKey, true);

  // ------------------------------------------------ opt-in page errors
  function reportError(fields) {
    if (!st.options.captureErrors || st.state !== "recording" || st.errorsSent >= 50) return;
    const key = fields.error_kind + fields.message;
    const now = performance.now();
    if (now - (st.lastErrors.get(key) || -1e9) < 5000) return;
    st.lastErrors.set(key, now);
    st.errorsSent++;
    send({ cmd: "browser_error", fields });
  }
  // Reports come from errors-main.js (page world, injected only when the
  // option is on). The page could fake these, so they are treated as page
  // reports: strictly typed, cleaned, shortened and rate-limited.
  function onPageError(e) {
    let d;
    try { d = JSON.parse(String(e.detail)); } catch (_) { return; }
    if (!d || typeof d !== "object") return;
    const str = (v) => (typeof v === "string" ? v : "");
    if (d.k === "script") {
      const src = str(d.f) ? P.sanitizeUrl(d.f, {}) : null;
      reportError({ error_kind: "script", message: P.sanitizeError(str(d.m)),
                    source: src ? `${src}:${Number(d.l) || 0}` : null });
    } else if (d.k === "resource") {
      const tag = str(d.tag).replace(/[^a-z0-9-]/gi, "").slice(0, 20);
      reportError({ error_kind: "resource", message: `Failed to load <${tag}>`,
                    source: str(d.u) ? P.sanitizeUrl(d.u, {}) : null });
    } else if (d.k === "promise") {
      reportError({ error_kind: "promise", message: P.sanitizeError(str(d.m)), source: null });
    }
  }
  document.addEventListener("auditor:page-error", onPageError);

  // ------------------------------------------------------------ toolbar
  // A mouse press must not take focus from the page, or Enter would press
  // that button again in place of saving the drawing. Tab still reaches them.
  bar.addEventListener("mousedown", (e) => e.preventDefault());
  bar.addEventListener("click", (e) => {
    if (!e.isTrusted) return;
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.tool) return void selectTool(b.dataset.tool);
    if (b.dataset.color) { st.color = b.dataset.color; return render(); }
    switch (b.dataset.a) {
      case "mark": return void doMark(null);
      case "pick": return setPicking(!st.picking);
      case "undo": return undo();
      case "clear": return clearShapes();
      case "collapse":
        st.collapsed = !st.collapsed;
        render();
        return void send({ cmd: "bar-prefs", collapsed: st.collapsed });
      case "pause": return void send({ cmd: "pause-toggle" });
      case "stop": return void send({ cmd: "stop" }).then((r) => { if (r && !r.ok) flash(r.error, { error: true }); });
    }
  });

  function moveBar(x, y) {
    st.barPos = { x: Math.min(Math.max(0, x), Math.max(0, innerWidth - 120)), y: Math.min(Math.max(0, y), Math.max(0, innerHeight - 40)) };
    Object.assign(bar.style, { left: st.barPos.x + "px", top: st.barPos.y + "px", right: "auto" });
  }

  // Drag the toolbar by its grip.
  (function drag() {
    const grip = $(".grip");
    let start = null;
    grip.addEventListener("pointerdown", (e) => {
      const r = bar.getBoundingClientRect();
      start = { x: e.clientX - r.left, y: e.clientY - r.top };
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener("pointermove", (e) => {
      if (!start) return;
      moveBar(e.clientX - start.x, e.clientY - start.y);
    });
    grip.addEventListener("pointerup", () => {
      if (start && st.barPos) send({ cmd: "bar-prefs", x: st.barPos.x, y: st.barPos.y });
      start = null;
    });
  })();

  let toastTimer = null;
  function flash(text, o = {}) {
    toast.textContent = text;
    toast.classList.toggle("err", Boolean(o.error));
    if (o.retry) {
      const b = document.createElement("button");
      b.textContent = "Retry";
      b.addEventListener("click", (e) => { if (e.isTrusted) { toast.style.display = "none"; doMark(null); } });
      toast.appendChild(b);
    }
    toast.style.pointerEvents = o.retry ? "auto" : "none";
    toast.style.display = "block";
    placeToast();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.style.display = "none"; }, o.retry ? 12000 : o.error ? 5000 : 1800);
  }

  // Below the toolbar, or above it when the toolbar sits at the bottom.
  function placeToast() {
    const b = bar.getBoundingClientRect();
    const h = toast.offsetHeight;
    toast.style.top = (b.bottom + 8 + h <= innerHeight ? b.bottom + 8 : Math.max(0, b.top - h - 8)) + "px";
  }

  function fmt(sec) {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  const tick = setInterval(() => {
    const t = st.state === "recording" ? st.t0 + (performance.now() - st.at) / 1000 : st.t0;
    timeEl.textContent = fmt(t);
    noteIfMoved();
  }, 250);

  function applyState(m) {
    st.state = m.state;
    st.t0 = m.t || 0;
    st.at = performance.now();
    st.markers = m.markers || 0;
    if (m.options) st.options = { ...st.options, ...m.options };
    if (m.health) showHealth(m.health);
    if (m.barPos) moveBar(m.barPos.x, m.barPos.y);
    if (typeof m.collapsed === "boolean") st.collapsed = m.collapsed;
    const paused = m.state === "paused";
    bar.classList.toggle("paused", paused);
    $(".state-text").textContent = paused ? "Paused" : "Recording";
    $('[data-a="pause"]').textContent = paused ? "Resume" : "Pause";
    $('[data-a="pause"]').classList.toggle("on", paused);
    render();
  }

  function showHealth(h) {
    const chip = $(".mic");
    const text = h.storage === "failing" ? "Not saving!"
      : { ok: "Mic on", off: "Mic off", silent: "Mic silent?", lost: "Mic lost", error: "No mic" }[h.mic] || "Mic";
    if (chip.textContent !== text) chip.textContent = text;
    chip.classList.toggle("bad", h.storage === "failing" || ["silent", "lost", "error"].includes(h.mic));
  }

  function nextFrames() {
    // requestAnimationFrame never fires in a background tab: do not wait for it for long.
    return new Promise((r) => { const t = setTimeout(r, 400); requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => { clearTimeout(t); r(); }, 30))); });
  }

  function teardown() {
    clearInterval(tick);
    removeEventListener("resize", onResize);
    removeEventListener("pointermove", onPickMove, true);
    removeEventListener("click", onPickClick, true);
    removeEventListener("click", onClick, true);
    removeEventListener("contextmenu", onClick, true);
    removeEventListener("keydown", onKey, true);
    removeEventListener("pageshow", onPageShow);
    document.removeEventListener("auditor:page-error", onPageError);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (_) { /* orphaned */ }
    watcher.disconnect();
    host.remove();
    delete window.__auditorContent;
  }

  // ----------------------------------------------------------- messages
  function onMessage(msg, _sender, sendResponse) {
    if (!msg || msg.to !== "content") return false;
    switch (msg.cmd) {
      case "hello":
        if (msg.options) st.options = { ...st.options, keepQuery: !!msg.options.keepQuery,
                                        keepHash: !!msg.options.keepHash, captureErrors: !!msg.options.captureErrors };
        sendResponse(pageFacts());
        return false;
      case "state": applyState(msg); sendResponse({ ok: true }); return false;
      case "toggle-tool":
        selectTool(msg.tool).then((r) => sendResponse(r));
        return true;
      case "ping":
        sendResponse({ alive: true, tool: st.tool, pending: pending(), committing: st.committing, markers: st.markers });
        return false;
      case "commit-pending":
        // Used by Stop: save an unfinished drawing before the recording ends.
        (pending() ? doMark(null) : Promise.resolve({ ok: true, empty: true })).then((r) => sendResponse(r));
        return true;
      case "flash": flash(msg.text, { error: Boolean(msg.error) }); sendResponse({ ok: true }); return false;
      case "prepare-capture":
        host.style.visibility = "hidden";
        st.hidden = true;
        st.committing = true; render();
        // If "restore" never arrives, bring the toolbar back anyway.
        clearTimeout(st.watchdog);
        st.watchdog = setTimeout(() => { host.style.visibility = ""; st.hidden = false; st.committing = false; render(); }, 8000);
        nextFrames().then(() => sendResponse({
          hidden: true, shapes: st.shapes, page: markerPage(), element: msg.element || null,
        }));
        return true;
      case "restore":
        clearTimeout(st.watchdog);
        host.style.visibility = "";
        st.hidden = false;
        st.committing = false;
        // A marker made from the popup or a shortcut used the drawing: clear it, now that it is saved.
        if (msg.committed) { st.shapes = []; st.current = null; st.tool = null; if (msg.id) st.markers = Math.max(st.markers, msg.id); redraw(); render(); }
        render();
        if (msg.flash) flash(msg.flash, { error: Boolean(msg.error), retry: Boolean(msg.retry) });
        sendResponse({ ok: true });
        return false;
      case "teardown": teardown(); sendResponse({ ok: true }); return false;
    }
    return false;
  }
  chrome.runtime.onMessage.addListener(onMessage);

  // Some pages rebuild the document and drop the toolbar; put it back.
  function ensure() { if (!host.isConnected) document.documentElement.appendChild(host); }
  const watcher = new MutationObserver(ensure);
  watcher.observe(document, { childList: true });
  watcher.observe(document.documentElement, { childList: true });
  function alive() { try { return Boolean(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } }

  // Back/Forward can restore this page as it was. Its drawing has already been
  // saved as a marker, and its state is stale.
  function onPageShow(e) {
    if (!e.persisted) return;
    st.shapes = []; st.current = null; st.tool = null;
    redraw(); render();
    send({ cmd: "hello-again", url: P.sanitizeUrl(location.href, st.options) });
  }
  addEventListener("pageshow", onPageShow);

  window.__auditorContent = { teardown, ensure, alive };
  render();
  resize();
  // After a navigation in the recorded tab the worker re-injects us; this
  // tells it the new (sanitized) address. Ignored when not recording.
  send({ cmd: "hello-again", url: P.sanitizeUrl(location.href, st.options) });
})();
