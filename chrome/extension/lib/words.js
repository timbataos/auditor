// Project words: fix names that transcription gets wrong. One rule per line,
// "wrong => right". Changes are review edits; the original transcript stays.

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parseWords(text) {
  return String(text || "").split(/\r?\n/).map((line) => {
    const [from, to] = line.split("=>").map((x) => x?.trim());
    return from && to ? [from.slice(0, 80), to.slice(0, 80)] : null;
  }).filter(Boolean).slice(0, 200);
}

export function applyWords(text, rules) {
  let out = String(text);
  for (const [from, to] of rules) {
    // Whole words only, in any alphabet.
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(from)}(?![\\p{L}\\p{N}])`, "giu"), () => to);
  }
  return out;
}
