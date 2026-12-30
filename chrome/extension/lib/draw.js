// Shape model and canvas rendering shared by the page overlay (classic
// content script) and the offscreen recorder. Shapes use the desktop
// format: {id, kind: pen|arrow|circle, color, width, points: [[x, y], ...]}
// in CSS pixels of the page viewport.
(function (root) {
  "use strict";
  const KINDS = ["pen", "arrow", "circle", "highlight"];
  const DEFAULT_COLOR = "#ff2d55";
  const HIGHLIGHT_COLOR = "#ffd60a";

  function makeShape(kind, points, id, color, width) {
    if (!KINDS.includes(kind)) throw new Error("unknown shape kind " + kind);
    if (!points || !points.length) return null;
    let pts = points;
    if (kind !== "pen") {
      if (points.length < 2) return null;
      pts = [points[0], points[points.length - 1]];
      if (Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) < 3) return null;
    }
    return {
      id, kind, color: color || DEFAULT_COLOR, width: width || 4,
      points: pts.map(([x, y]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]),
    };
  }

  function drawShape(ctx, s, scale) {
    const pts = s.points.map(([x, y]) => [x * scale, y * scale]);
    ctx.save();
    ctx.strokeStyle = s.color || DEFAULT_COLOR;
    ctx.fillStyle = s.color || DEFAULT_COLOR;
    ctx.lineWidth = (s.width || 4) * scale;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    if (s.kind === "pen") {
      ctx.moveTo(pts[0][0], pts[0][1]);
      if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.1, pts[0][1]);
      for (const [x, y] of pts.slice(1)) ctx.lineTo(x, y);
      ctx.stroke();
    } else if (s.kind === "arrow") {
      const [[x1, y1], [x2, y2]] = pts;
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(12 * scale, ctx.lineWidth * 3.5);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 7), y2 - head * Math.sin(ang - Math.PI / 7));
      ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 7), y2 - head * Math.sin(ang + Math.PI / 7));
      ctx.closePath();
      ctx.fill();
    } else if (s.kind === "highlight") {
      const [[x1, y1], [x2, y2]] = pts;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = Math.max(1, 2 * scale);
      ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    } else if (s.kind === "circle") {
      const [[x1, y1], [x2, y2]] = pts;
      const rx = Math.abs(x2 - x1) / 2;
      const ry = Math.abs(y2 - y1) / 2;
      ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.max(rx, 0.5), Math.max(ry, 0.5), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawShapes(ctx, shapes, scale) {
    for (const s of shapes || []) drawShape(ctx, s, scale);
  }

  function drawMarkerBadge(ctx, number, scale) {
    const x = 12 * scale, y = 12 * scale, w = 64 * scale, h = 36 * scale, r = 8 * scale;
    ctx.save();
    ctx.fillStyle = "rgba(20,20,20,0.82)";
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `bold ${Math.round(20 * scale)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("#" + number, x + w / 2, y + h / 2);
    ctx.restore();
  }

  function drawElementBox(ctx, b, scale) {
    if (!b) return;
    ctx.save();
    ctx.strokeStyle = "#0a84ff";
    ctx.lineWidth = 3 * scale;
    ctx.setLineDash([8 * scale, 5 * scale]);
    ctx.strokeRect(b.x * scale, b.y * scale, b.width * scale, b.height * scale);
    ctx.restore();
  }

  root.AuditorDraw = { KINDS, DEFAULT_COLOR, HIGHLIGHT_COLOR, makeShape, drawShape, drawShapes, drawMarkerBadge, drawElementBox };
})(globalThis);
