// Build the installable unpacked folder and the distributable zip:
//   dist/auditor-chrome/              -> chrome://extensions > Load unpacked
//   dist/auditor-chrome-<version>.zip -> auditor-chrome/, companion/, INSTALL.md
// Only an explicit allow-list of file types is copied; logs, secrets and
// test files never get in.
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, statSync, copyFileSync } from "node:fs";
import { dirname, join, relative, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildZip } from "../extension/lib/zip.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "extension");
const DIST = join(ROOT, "dist");
const extra = (process.env.AUDITOR_TX_CONNECT || "").split(/\s+/).filter(Boolean);
const OUT = join(DIST, extra.length ? "auditor-chrome-private" : "auditor-chrome");
// The ROCK transcription service ships as source only: no venv, model, token or logs.
const SVC = join(ROOT, "..", "transcribe-service");
const SERVICE_FILES = ["requirements.txt", "config.example.json", "deploy/auditor-transcribe.service", "start_local.py", "Start-Auditor-Transcription.cmd", "Start-Auditor-Transcription.command", "start-auditor-transcription.sh", "LOCAL_SETUP.md",
  ...readdirSync(join(SVC, "auditor_transcribe")).filter((n) => n.endsWith(".py")).sort().map((n) => `auditor_transcribe/${n}`)];
const ALLOWED = new Set([".js", ".html", ".css", ".json", ".png"]);
const manifest = JSON.parse(readFileSync(join(SRC, "manifest.json"), "utf8"));
// AUDITOR_TX_CONNECT="http://100.x.y.z:18830 https://host.tailnet.ts.net" adds private
// transcription endpoints to the content security policy of this build.
const publicManifestText = JSON.stringify(manifest, null, 2) + "\n";
for (const o of extra) {
  const u = new URL(o);
  if (!/^https?:$/.test(u.protocol) || !(u.hostname === "127.0.0.1" || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(u.hostname) || u.hostname.endsWith(".ts.net")))
    throw new Error(`refusing non-private transcription origin: ${o}`);
  manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages
    .replace(/connect-src ([^;]*)/, (m, v) => `connect-src ${v} ${u.origin}`);
}
const manifestText = JSON.stringify(manifest, null, 2) + "\n";

function walk(dir) {
  return readdirSync(dir).sort().flatMap((n) => {
    const p = join(dir, n);
    if (n.startsWith(".")) return [];
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

rmSync(OUT, { recursive: true, force: true });
const files = walk(SRC).filter((p) => ALLOWED.has(extname(p)));
for (const f of files) {
  const dest = join(OUT, relative(SRC, f));
  mkdirSync(dirname(dest), { recursive: true });
  if (relative(SRC, f) === "manifest.json") writeFileSync(dest, manifestText);
  else copyFileSync(f, dest);
}

// Fail the build if anything referenced by the manifest or pages is missing.
const need = ["background.js", "popup.html", "offscreen.html", "review.html", "mic.html", "content.js", "help.html",
              ...Object.values(manifest.icons)];
for (const n of need) statSync(join(OUT, n));

const entries = files.map((f) => ({ name: `auditor-chrome/${relative(SRC, f).replace(/\\/g, "/")}`,
                                     data: relative(SRC, f) === "manifest.json" ? Buffer.from(manifestText) : readFileSync(f), compress: extname(f) !== ".png" }));
entries.push({ name: "companion/transcribe_audio.py", data: readFileSync(join(ROOT, "companion", "transcribe_audio.py")), compress: true });
entries.push({ name: "TRANSCRIPTION.md", data: readFileSync(join(ROOT, "TRANSCRIPTION.md")), compress: true });
entries.push({ name: "CHANGELOG.md", data: readFileSync(join(ROOT, "CHANGELOG.md")), compress: true });
entries.push({ name: "transcribe-service/README.md", data: readFileSync(join(SVC, "README.md")), compress: true });
const serviceEntries = [...SERVICE_FILES, "README.md"].map(f => ({ name: `transcribe-service/${f}`, data: readFileSync(join(SVC, f)), compress: true, mode: /\.(sh|command)$/.test(f) ? 0o755 : 0o644 }));
entries.push(...serviceEntries.filter(e=>e.name!=="transcribe-service/README.md"));
for (const f of ["USER_GUIDE.md", "PRIVACY.md", "TROUBLESHOOTING.md"]) entries.push({name:f,data:readFileSync(join(ROOT,"docs",f)),compress:true});
for (const f of ["__init__.py","clock.py","storage.py","config.py","transcript.py"]) entries.push({name:`auditor/${f}`,data:readFileSync(join(ROOT,"..","auditor",f)),compress:true});
entries.push({ name: "LICENSE", data: readFileSync(join(ROOT, "..", "LICENSE")), compress: true });
entries.push({ name: "INSTALL.md", data: readFileSync(join(ROOT, "README.md")), compress: true });
const zip = await buildZip(entries, new Date(2026, 11, 1, 12, 0, 0));
const zipPath = join(DIST, `auditor-chrome-${manifest.version}${extra.length?"-private":""}.zip`);
mkdirSync(DIST, { recursive: true });
writeFileSync(zipPath, Buffer.from(await zip.arrayBuffer()));
console.log(JSON.stringify({ unpacked: OUT, zip: zipPath, files: files.length, zip_bytes: zip.size }));

// Store upload: manifest must sit at the archive root, without companion source or docs.
const storeEntries = files.map(f => ({name:relative(SRC,f).replace(/\\/g,"/"),data:relative(SRC,f)==="manifest.json"?Buffer.from(publicManifestText):readFileSync(f),compress:extname(f)!==".png"}));
const storeZip=await buildZip(storeEntries,new Date(2026,11,1,12,0,0));
const storePath=join(DIST,`auditor-store-${manifest.version}.zip`);
writeFileSync(storePath,Buffer.from(await storeZip.arrayBuffer()));
console.log(JSON.stringify({store_zip:storePath,zip_bytes:storeZip.size}));

// The optional public transcription companion is independent of the extension.
const companionZip = await buildZip([...serviceEntries, {name:"LICENSE", data:readFileSync(join(ROOT,"..","LICENSE")), compress:true}], new Date(2026,11,1,12,0,0));
const companionPath = join(DIST, `auditor-transcription-${manifest.version}.zip`);
writeFileSync(companionPath, Buffer.from(await companionZip.arrayBuffer()));
console.log(JSON.stringify({companion_zip:companionPath,zip_bytes:companionZip.size}));
