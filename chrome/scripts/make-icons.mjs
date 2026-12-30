// Draw the extension icons (red record dot on a dark rounded square) as
// PNG files without any image library.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "../extension/lib/zip.js";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "extension", "icons");
mkdirSync(out, { recursive: true });

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const r = size * 0.22; // corner radius
  const c = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const o = y * (size * 4 + 1) + 1 + x * 4;
      // rounded square coverage (simple supersampling)
      let cover = 0;
      let dot = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        const px = x + (sx + 0.5) / 4;
        const py = y + (sy + 0.5) / 4;
        const dx = Math.max(r - px, 0, px - (size - r));
        const dy = Math.max(r - py, 0, py - (size - r));
        if (dx * dx + dy * dy <= r * r) cover++;
        if ((px - 0.5 - c) ** 2 + (py - 0.5 - c) ** 2 <= (size * 0.27) ** 2) dot++;
      }
      const a = cover / 16;
      const d = dot / 16;
      raw[o] = Math.round(30 * (1 - d) + 228 * d);
      raw[o + 1] = Math.round(30 * (1 - d) + 0 * d);
      raw[o + 2] = Math.round(36 * (1 - d) + 47 * d);
      raw[o + 3] = Math.round(255 * a);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
                        chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

for (const s of [16, 32, 48, 128]) writeFileSync(join(out, `icon${s}.png`), png(s));
console.log(`icons written to ${out}`);
