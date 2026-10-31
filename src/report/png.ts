/**
 * A minimal PNG writer and checker (RGBA, 8 bits per channel, no filter, zlib from node:zlib), so the
 * trace pictures need no native or third-party image library. CRC32 is the PNG one (polynomial
 * 0xEDB88320), from a table built here.
 */
import { deflate, deflateSync, inflateSync } from 'node:zlib';
import { promisify } from 'node:util';

const deflateAsync = promisify(deflate);

/** zlib level for the pictures: 3 is several times faster than 9 and the flat drawings stay small. */
export const PNG_LEVEL = 3;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC32 over the bytes (PNG and zlib flavour). */
export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** The IHDR chunk data and the filtered scanlines (every row "none") for width x height RGBA pixels. */
function prepare(width: number, height: number, rgba: Uint8Array): { ihdr: Uint8Array; raw: Uint8Array } {
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0)) throw new RangeError('encodePng: bad size');
  if (rgba.length !== width * height * 4) throw new RangeError('encodePng: pixel buffer does not match the size');
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering (each row says "none")
  ihdr[12] = 0; // no interlace
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return { ihdr, raw };
}

function assemble(ihdr: Uint8Array, idat: Uint8Array): Uint8Array {
  const parts = [SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(idat.buffer, idat.byteOffset, idat.byteLength)), chunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Encode width x height RGBA pixels (row-major, 4 bytes per pixel) as a PNG file (synchronous zlib). */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const { ihdr, raw } = prepare(width, height, rgba);
  return assemble(ihdr, deflateSync(raw, { level: PNG_LEVEL }));
}

/** The same bytes as encodePng, with the compression on the libuv thread pool so the event loop stays free. */
export async function encodePngAsync(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  const { ihdr, raw } = prepare(width, height, rgba);
  return assemble(ihdr, await deflateAsync(raw, { level: PNG_LEVEL }));
}

/**
 * Check that bytes are a well-formed PNG: the signature, an IHDR first, every chunk's CRC, IDAT data
 * that inflates to the size the header implies (8-bit RGBA or RGB), and IEND last. Used by the
 * scripted model server to refuse image blocks that are not real PNG pictures, and by the tests.
 */
export function checkPng(bytes: Uint8Array): { ok: true; width: number; height: number } | { ok: false; reason: string } {
  if (bytes.length < 8 + 25 + 12) return { ok: false, reason: 'too short' };
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return { ok: false, reason: 'no PNG signature' };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 8;
  let width = 0, height = 0, colour = -1;
  const idat: Uint8Array[] = [];
  let first = true;
  let ended = false;
  while (o + 12 <= bytes.length) {
    const len = dv.getUint32(o);
    if (o + 12 + len > bytes.length) return { ok: false, reason: 'chunk runs past the end' };
    const type = String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]);
    const crc = dv.getUint32(o + 8 + len);
    if (crc32(bytes, o + 4, o + 8 + len) !== crc) return { ok: false, reason: `bad CRC in ${type}` };
    if (first) {
      if (type !== 'IHDR' || len !== 13) return { ok: false, reason: 'IHDR is not first' };
      width = dv.getUint32(o + 8);
      height = dv.getUint32(o + 12);
      if (bytes[o + 16] !== 8) return { ok: false, reason: 'not 8 bits per channel' };
      colour = bytes[o + 17];
      if (colour !== 6 && colour !== 2) return { ok: false, reason: 'not RGB or RGBA' };
      first = false;
    } else if (type === 'IDAT') idat.push(bytes.subarray(o + 8, o + 8 + len));
    else if (type === 'IEND') {
      ended = true;
      o += 12 + len;
      break;
    }
    o += 12 + len;
  }
  if (!ended) return { ok: false, reason: 'no IEND' };
  if (o !== bytes.length) return { ok: false, reason: 'bytes after IEND' };
  if (!(width > 0 && height > 0) || width > 10000 || height > 10000) return { ok: false, reason: 'bad size' };
  if (!idat.length) return { ok: false, reason: 'no IDAT' };
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength))));
  } catch {
    return { ok: false, reason: 'IDAT does not inflate' };
  }
  const bpp = colour === 6 ? 4 : 3;
  if (raw.length !== (width * bpp + 1) * height) return { ok: false, reason: 'image data size does not match the header' };
  return { ok: true, width, height };
}
