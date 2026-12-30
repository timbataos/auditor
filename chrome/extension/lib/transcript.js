// Transcript format, TXT/SRT writers and importers.
// Same data format as desktop auditor/transcript.py:
// {source, language, segments: [{id: "s0001", start, end, text}]}

import { round3, timecode } from "./clock.js";

export function normalizeSegments(segments) {
  const sorted = [...segments].sort((a, b) => Number(a.start) - Number(b.start));
  const out = [];
  for (const s of sorted) {
    const text = String(s.text ?? "").split(/\s+/).filter(Boolean).join(" ");
    if (!text) continue;
    const start = Number(s.start);
    const end = Number(s.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    out.push({
      id: `s${String(out.length + 1).padStart(4, "0")}`,
      start: round3(start),
      end: round3(Math.max(end, start)),
      text,
    });
  }
  return out;
}

export function makeTranscript(segments, source, language = null) {
  return { source, language, segments: normalizeSegments(segments) };
}

export function srtTime(seconds) {
  let ms = Math.round(Math.max(0, seconds) * 1000);
  const h = Math.floor(ms / 3_600_000);
  ms -= h * 3_600_000;
  const m = Math.floor(ms / 60_000);
  ms -= m * 60_000;
  const s = Math.floor(ms / 1000);
  ms -= s * 1000;
  const p = (n, w) => String(n).padStart(w, "0");
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)},${p(ms, 3)}`;
}

export function toSrt(segments) {
  return segments
    .map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`)
    .join("\n");
}

export function toTxt(segments, markers = []) {
  const rows = segments.map((s) => [s.start, `[${timecode(s.start)}] ${s.text}`]);
  for (const m of markers) rows.push([m.t, `[${timecode(m.t)}] ===== MARKER #${m.id} =====`]);
  // Stable sort keeps speech before a marker at the same time, like Python.
  rows.sort((a, b) => a[0] - b[0]);
  return rows.map((r) => r[1]).join("\n") + (rows.length ? "\n" : "");
}

function srtSeconds(ts) {
  const [h, m, rest] = ts.replace(".", ",").split(":");
  const [s, ms] = rest.split(",");
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
}

export function parseSrt(text) {
  const segs = [];
  const clean = String(text).replace(/^﻿/, "").replace(/\r\n/g, "\n").trim();
  if (!clean) return segs;
  for (const block of clean.split(/\n\s*\n/)) {
    const lines = block.trim().split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->").map((x) => x.trim().split(" ")[0]);
    const start = srtSeconds(a);
    const end = srtSeconds(b);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    segs.push({ start, end, text: lines.slice(i + 1).join(" ") });
  }
  return segs;
}

// Manual fallback: one line per segment, "M:SS text" or "H:MM:SS[.mmm] text".
// A segment ends where the next one starts (last one: +5 s).
export function parseManual(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^\[?((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\]?\s+(.+)$/);
    if (!m) continue;
    const parts = m[1].replace(",", ".").split(":").map(Number);
    const secs = parts.reduce((acc, p) => acc * 60 + p, 0);
    rows.push({ start: secs, text: m[2] });
  }
  rows.sort((a, b) => a.start - b.start);
  return rows.map((r, i) => ({
    start: r.start,
    end: i + 1 < rows.length ? Math.max(r.start, rows[i + 1].start) : r.start + 5,
    text: r.text,
  }));
}

// Accepts desktop transcript.json, the companion's JSON output, a bare
// segment array, SRT, or manual "M:SS text" lines.
export function parseAny(text, filename = "") {
  const trimmed = String(text).replace(/^﻿/, "").trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const data = JSON.parse(trimmed);
    const segs = Array.isArray(data) ? data : data.segments;
    if (!Array.isArray(segs)) throw new Error("JSON has no segments list");
    return { segments: segs, language: Array.isArray(data) ? null : data.language ?? null,
             source: Array.isArray(data) ? `imported:${filename}` : data.source || `imported:${filename}` };
  }
  if (trimmed.includes("-->")) return { segments: parseSrt(trimmed), language: null, source: `imported:${filename || "srt"}` };
  return { segments: parseManual(trimmed), language: null, source: "manual" };
}
