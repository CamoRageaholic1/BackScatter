/**
 * Telcordia SR-4731 Issue 2 writer: Map, GenParams, SupParams, FxdParams, KeyEvents, DataPts, Cksum.
 * Field layouts and units mirror src/sor/parse.ts (and pyotdr), so parseSor(writeSor(x)) round-trips
 * to the storage resolution: 0.001 dB x scale for samples, 100 ps (about 2 cm) for event positions,
 * 1e-8 us per point (about 2 um) for the sample spacing.
 */
import type { SorEventKind, SorWriteInput } from '../contract.js';
import { crc16CcittFalse } from './crc.js';
import { mToSpacing, mToTime } from './parse.js';

class Out {
  private buf = new Uint8Array(4096);
  len = 0;
  private grow(n: number) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }
  u8(v: number) { this.grow(1); this.buf[this.len++] = v & 0xff; }
  u16(v: number) { const x = clampInt(v, 0, 0xffff); this.grow(2); this.buf[this.len++] = x & 0xff; this.buf[this.len++] = (x >>> 8) & 0xff; }
  i16(v: number) { this.u16(clampInt(v, -0x8000, 0x7fff) & 0xffff); }
  u32(v: number) { const x = clampInt(v, 0, 0xffffffff); this.grow(4); for (let i = 0; i < 4; i++) this.buf[this.len++] = Math.floor(x / 2 ** (8 * i)) & 0xff; }
  i32(v: number) { const x = clampInt(v, -0x80000000, 0x7fffffff); this.u32(x < 0 ? x + 0x100000000 : x); }
  chars(s: string, n: number) { for (let i = 0; i < n; i++) this.u8(i < s.length ? s.charCodeAt(i) & 0x7f : 0x20); }
  cstr(s: string) {
    const b = new TextEncoder().encode((s ?? '').replace(/\0/g, ''));
    this.grow(b.length + 1); this.buf.set(b, this.len); this.len += b.length; this.buf[this.len++] = 0;
  }
  bytes(): Uint8Array { return this.buf.slice(0, this.len); }
}

function clampInt(v: number, lo: number, hi: number): number {
  const r = Math.round(Number.isFinite(v) ? v : 0);
  return r < lo ? lo : r > hi ? hi : r;
}

function typeCode(kind: SorEventKind | undefined, isEnd: boolean, refl: number | null): string {
  const k = kind === 'saturated' ? '2' : kind === 'nonreflective' ? '0' : kind === 'reflective' ? '1' : refl !== null && refl !== undefined ? '1' : '0';
  return k + (isEnd ? 'E' : 'F') + '9999LS';
}

/** Build a valid SR-4731 Issue 2 file. */
export function writeSor(input: SorWriteInput): Uint8Array {
  const ior = input.groupIndex;
  if (!(ior > 1 && ior < 2)) throw new RangeError(`groupIndex ${ior} is not a plausible group index`);
  if (!(input.spacingM > 0)) throw new RangeError('spacingM must be > 0');
  const n = input.samplesDb.length;
  if (n < 2) throw new RangeError('samplesDb needs at least 2 samples');
  if (n > 0x7fffffff / 2) throw new RangeError('too many samples');
  const g = input.general ?? {};
  const sup = input.supplier ?? {};
  const lambda = Math.round(input.wavelengthNm);

  // ── samples: offset so the top is <= 0 dB, pick a scale factor that covers the span
  let vmax = -Infinity, vmin = Infinity;
  for (let i = 0; i < n; i++) { const v = Number(input.samplesDb[i]); if (Number.isFinite(v)) { if (v > vmax) vmax = v; if (v < vmin) vmin = v; } }
  if (!Number.isFinite(vmax)) { vmax = 0; vmin = 0; }
  const shift = vmax > 0 ? -vmax : 0;
  const span = -(vmin + shift);
  const scale = span <= 65.535 ? 1000 : Math.min(65535, Math.ceil((span / 65.535) * 1000));
  const lsb = scale / 1e6; // dB per count
  const raw = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const v = Number(input.samplesDb[i]);
    raw[i] = Number.isFinite(v) ? clampInt(-(v + shift) / lsb, 0, 0xffff) : 0xffff;
  }

  const blocks: Array<{ name: string; body: Uint8Array }> = [];
  const block = (name: string, fill: (o: Out) => void) => {
    const o = new Out();
    o.cstr(name);
    fill(o);
    blocks.push({ name, body: o.bytes() });
  };

  block('GenParams', (o) => {
    o.chars((g.language || 'EN').slice(0, 2), 2);
    o.cstr(g.cableId ?? '');
    o.cstr(g.fiberId ?? '');
    o.u16(g.fiberType ?? 652);
    o.u16(g.wavelengthNm ?? lambda);
    o.cstr(g.locationA ?? '');
    o.cstr(g.locationB ?? '');
    o.cstr(g.cableCode ?? '');
    o.chars((g.buildCondition || 'CC').slice(0, 2), 2);
    o.i32(g.userOffset ?? 0);
    o.i32(g.userOffsetDistance ?? 0);
    o.cstr(g.operator ?? '');
    o.cstr(g.comment ?? '');
  });
  block('SupParams', (o) => {
    o.cstr(sup.name ?? 'Backscatter');
    o.cstr(sup.mainframeId ?? 'Backscatter OTDR simulator');
    o.cstr(sup.mainframeSn ?? '');
    o.cstr(sup.moduleId ?? '');
    o.cstr(sup.moduleSn ?? '');
    o.cstr(sup.softwareRev ?? 'backscatter-api');
    o.cstr(sup.other ?? 'simulated trace');
  });
  const rangeM = n * input.spacingM;
  const th = input.thresholds ?? {};
  block('FxdParams', (o) => {
    o.u32(input.timestamp ?? Math.floor(Date.now() / 1000));
    o.chars('mt', 2);
    o.u16(lambda * 10);                       // actual wavelength, 0.1 nm
    o.i32(0);                                 // acquisition offset
    o.i32(0);                                 // acquisition offset distance
    o.u16(1);                                 // one pulse width
    o.u16(input.pulseNs);
    o.u32(mToSpacing(input.spacingM, ior));   // data spacing
    o.u32(n);                                 // points for this pulse
    o.u32(ior * 1e5);                         // group index
    o.u16(-input.backscatterCoefDb * 10);     // backscatter coefficient (positive, 0.1 dB)
    o.u32(input.averages ?? Math.max(1, Math.round((input.averagingTimeS ?? 30) * 1000)));
    o.u16((input.averagingTimeS ?? 30) * 10); // averaging time, 0.1 s
    o.u32(mToTime(rangeM, ior));              // acquisition range (100 ps)
    o.i32(Math.round(rangeM * 10));           // acquisition range distance (0.1 m)
    o.i32(0);                                 // front panel offset
    o.u16(0); o.i16(0);                       // noise floor level / scale (not stored)
    o.u16(0);                                 // power offset first point
    o.u16((th.lossDb ?? 0.05) * 1000);
    o.u16(-(th.reflDb ?? -65) * 1000);
    o.u16((th.eofDb ?? 3) * 1000);
    o.chars('ST', 2);
    o.i32(0); o.i32(0); o.i32(0); o.i32(0);
  });
  const evs = (input.events ?? []).slice().sort((a, b) => a.distanceM - b.distanceM);
  block('KeyEvents', (o) => {
    o.u16(evs.length);
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      const t = mToTime(e.distanceM, ior);
      const prev = i > 0 ? mToTime(evs[i - 1].distanceM, ior) : t;
      const next = i + 1 < evs.length ? mToTime(evs[i + 1].distanceM, ior) : mToTime(rangeM, ior);
      o.u16(i + 1);
      o.u32(t);
      o.i16((e.slopeDbPerKm ?? 0) * 1000);
      o.i16((e.spliceLossDb ?? 0) * 1000);
      o.i32(e.reflectanceDb === null || e.reflectanceDb === undefined ? 0 : e.reflectanceDb * 1000);
      o.chars(typeCode(e.kind, !!e.isEnd, e.reflectanceDb ?? null), 8);
      const pw = mToTime((0.299792458 * input.pulseNs) / (2 * ior), ior);
      o.u32(prev); o.u32(t); o.u32(t + pw); o.u32(next); o.u32(t + pw / 2); // markers
      o.cstr(e.comment ?? '');
    }
    const s = input.eventSummary ?? {};
    const end = evs.find((e) => e.isEnd);
    const lossEnd = s.fiberLengthM ?? (end ? end.distanceM : evs.length ? evs[evs.length - 1].distanceM : 0);
    o.i32((s.totalLossDb ?? 0) * 1000);
    o.i32(mToTime(s.fiberStartM ?? 0, ior));
    o.u32(mToTime(lossEnd, ior));
    o.u16((s.orlDb ?? 0) * 1000);
    o.i32(mToTime(s.orlStartM ?? 0, ior));
    o.u32(mToTime(s.orlEndM ?? lossEnd, ior));
  });
  block('DataPts', (o) => {
    o.u32(n);
    o.i16(1);
    o.u32(n);
    o.u16(scale);
    for (let i = 0; i < n; i++) o.u16(raw[i]);
  });

  // ── map (sizes include each block's own name header); Cksum is "Cksum\0" + 2 bytes
  const names = blocks.map((b) => b.name).concat(['Cksum']);
  const sizes = blocks.map((b) => b.body.length).concat([8]);
  let mapSize = 4 + 2 + 4 + 2;
  for (const nm of names) mapSize += nm.length + 1 + 2 + 4;
  const m = new Out();
  m.cstr('Map');
  m.u16(200);
  m.u32(mapSize);
  m.u16(names.length + 1);
  for (let i = 0; i < names.length; i++) { m.cstr(names[i]); m.u16(200); m.u32(sizes[i]); }
  const map = m.bytes();
  if (map.length !== mapSize) throw new Error('internal: map size mismatch');

  const total = mapSize + sizes.reduce((a, b) => a + b, 0);
  const file = new Uint8Array(total);
  let p = 0;
  file.set(map, p); p += map.length;
  for (const b of blocks) { file.set(b.body, p); p += b.body.length; }
  const ck = 'Cksum\0';
  for (let i = 0; i < ck.length; i++) file[p + i] = ck.charCodeAt(i);
  p += ck.length;
  const crc = crc16CcittFalse(file, 0, p);
  file[p] = crc & 0xff; file[p + 1] = (crc >>> 8) & 0xff;
  return file;
}
