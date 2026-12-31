// Minimal ZIP writer (no dependencies). Media is stored; text can be
// deflated with the built-in CompressionStream. Builds a Blob from parts,
// so large recordings are streamed for the CRC and never copied whole.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

async function blobCrc(blob) {
  let crc = 0;
  const reader = blob.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return crc;
    crc = crc32(value, crc);
  }
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const out = new Blob([bytes]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [time, date];
}

const enc = new TextEncoder();
const MAX32 = 0xffffffff;

export function safeZipPath(name) {
  const parts = String(name).replace(/\\/g, "/").split("/").filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) throw new Error(`bad zip path: ${name}`);
  return parts.join("/");
}

// entries: [{name, data: string|Uint8Array|Blob, compress?: boolean}]
export async function buildZip(entries, date = new Date()) {
  const [dtime, ddate] = dosDateTime(date);
  const parts = [];
  const central = [];
  let offset = 0;
  const seen = new Set();
  for (const entry of entries) {
    const name = safeZipPath(entry.name);
    if (seen.has(name)) throw new Error(`duplicate zip entry: ${name}`);
    seen.add(name);
    const nameBytes = enc.encode(name);
    let data = entry.data;
    if (typeof data === "string") data = enc.encode(data);
    let crc;
    let size;
    let payload;
    let method = 0;
    if (data instanceof Blob) {
      size = data.size;
      crc = await blobCrc(data);
      payload = data;
    } else {
      size = data.length;
      crc = crc32(data);
      payload = data;
      if (entry.compress && size > 64) {
        const z = await deflateRaw(data);
        if (z.length < size) { payload = z; method = 8; }
      }
    }
    const csize = payload instanceof Blob ? payload.size : payload.length;
    if (size >= MAX32 || csize >= MAX32 || offset >= MAX32) throw new Error("archive too large (over 4 GB)");
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true);
    local.setUint16(10, dtime, true);
    local.setUint16(12, ddate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, csize, true);
    local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, payload);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, entry.mode ? (3 << 8) | 20 : 20, true);
    if (entry.mode) cen.setUint32(38, ((0o100000 | entry.mode) << 16) >>> 0, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, method, true);
    cen.setUint16(12, dtime, true);
    cen.setUint16(14, ddate, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, csize, true);
    cen.setUint32(24, size, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + csize;
  }
  const cenSize = central.reduce((n, p) => n + p.length, 0);
  if (entries.length > 0xffff) throw new Error("too many files for a zip");
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, cenSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}
