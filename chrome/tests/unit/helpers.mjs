import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CHROME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REPO = join(CHROME_DIR, "..");
const venv = join(REPO, ".venv", "bin", "python");
export const PYTHON = process.env.AUDITOR_PY || (existsSync(venv) ? venv : "python3");
export const HAVE_DESKTOP = existsSync(join(REPO, "auditor", "timeline.py"));

// Call the desktop Python implementation (read-only, no bytecode written).
export function desktop(fn, args) {
  const r = spawnSync(PYTHON, ["-B", join(CHROME_DIR, "tests", "py", "desktop_ref.py")], {
    input: JSON.stringify({ fn, args }), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.status !== 0) throw new Error(`python failed: ${r.stderr.slice(-800)}`);
  return JSON.parse(r.stdout);
}

export function pythonHas(mod) {
  return spawnSync(PYTHON, ["-B", "-c", `import ${mod}`]).status === 0;
}

// Deterministic pseudo-random numbers for synthetic data.
export function rng(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
