/** CRC-16 helpers for SR-4731 checksums. */

function table(poly: number): Uint16Array {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ poly) & 0xffff : (c << 1) & 0xffff;
    t[i] = c;
  }
  return t;
}
const T1021 = table(0x1021);

function crc(buf: Uint8Array, start: number, end: number, init: number): number {
  let c = init & 0xffff;
  for (let i = start; i < end; i++) c = ((c << 8) & 0xffff) ^ T1021[((c >>> 8) ^ buf[i]) & 0xff];
  return c;
}

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, no xor-out): the SR-4731 checksum. */
export function crc16CcittFalse(buf: Uint8Array, start = 0, end = buf.length): number {
  return crc(buf, start, end, 0xffff);
}

/** CRC-16/XMODEM (poly 0x1021, init 0x0000): what some vendors (e.g. Anritsu) store instead. */
export function crc16Xmodem(buf: Uint8Array, start = 0, end = buf.length): number {
  return crc(buf, start, end, 0x0000);
}
