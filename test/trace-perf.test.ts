/**
 * Cost bounds on crafted uploads: parse + analyze + pick must stay under about 2 s each, however
 * the file is built (many key events, a pulse thousands of samples wide, the most samples the
 * reader accepts, dense events, noise), and oversized counts fail fast with SorParseError.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSor, SorParseError, MAX_KEY_EVENTS, MAX_SAMPLES } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { analyzeTrace, pickFaultEvent } from '../src/trace/analyze.js';
import type { SorWriteInput } from '../src/contract.js';

const BUDGET_MS = 2000;
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const base = (samplesDb: Float32Array, spacingM: number, pulseNs: number, events: SorWriteInput['events'] = []): SorWriteInput =>
  ({ wavelengthNm: 1550, pulseNs, groupIndex: 1.4682, backscatterCoefDb: -81.7, spacingM, samplesDb, events });
function timed(name: string, bytes: Uint8Array): number {
  const t0 = Date.now();
  const t = analyzeTrace(parseSor(bytes));
  pickFaultEvent(t);
  const ms = Date.now() - t0;
  console.log(`${name}: ${(bytes.length / 1e6).toFixed(2)} MB, parse + analyze + pick ${ms} ms`);
  assert.ok(ms < BUDGET_MS, `${name} took ${ms} ms`);
  return ms;
}

test(`${MAX_KEY_EVENTS} distinct low-loss reflective key events on a 1 M-sample trace`, () => {
  const r = rng(1), n = MAX_SAMPLES, dx = 0.5, y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = -20 - 0.00001 * i + 0.01 * r();
  const gap = (n * dx) / (MAX_KEY_EVENTS + 1);
  const evs = Array.from({ length: MAX_KEY_EVENTS }, (_, j) => ({ distanceM: (j + 0.5) * gap, spliceLossDb: 0.01, reflectanceDb: -30 - 10 * r(), slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' as const }));
  timed('max key events', writeSor(base(y, dx, 100, evs)));
});

test('more key events than any OTDR stores fail fast with SorParseError', () => {
  const y = new Float32Array(20000).map((_, i) => -20 - 0.0002 * i);
  const evs = Array.from({ length: MAX_KEY_EVENTS + 1 }, (_, j) => ({ distanceM: j * 10, spliceLossDb: 0.01, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: false }));
  const b = writeSor(base(y, 1, 100, evs));
  const t0 = Date.now();
  assert.throws(() => parseSor(b), (e: unknown) => e instanceof SorParseError && /too many key events/.test(e.message));
  assert.ok(Date.now() - t0 < 200);
  // a header that claims 65,535 events (the most the u16 count can say)
  const ok = writeSor(base(y, 1, 100, evs.slice(0, 5)));
  const ke = parseSor(ok).blocks.find((x) => x.name === 'KeyEvents')!;
  const m = ok.slice();
  const at = ke.offset + 'KeyEvents\0'.length;
  m[at] = 0xff; m[at + 1] = 0xff;
  const t1 = Date.now();
  assert.throws(() => parseSor(m), (e: unknown) => e instanceof SorParseError && /too many key events/.test(e.message));
  assert.ok(Date.now() - t1 < 200);
});

test('huge pulse / spacing ratio (20 us pulse at 5 cm: 40,000 samples per pulse)', () => {
  const r = rng(2), n = MAX_SAMPLES, y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = -20 - 0.00001 * i + 0.01 * r();
  const evs = Array.from({ length: 80 }, (_, j) => ({ distanceM: j * 600, spliceLossDb: 0.1, reflectanceDb: -40, slopeDbPerKm: 0.2, isEnd: false, kind: 'reflective' as const }));
  timed('wide pulse', writeSor(base(y, 0.05, 20000, evs)));
});

test('the most samples accepted, event-dense clean backscatter (engine worst case)', () => {
  const r = rng(3);
  for (const [n, dx, every] of [[MAX_SAMPLES, 0.25, 30], [MAX_SAMPLES, 0.1, 5], [262144, 0.25, 10], [65536, 0.25, 10]] as const) {
    const y = new Float32Array(n);
    let lvl = -20;
    for (let i = 0; i < n; i++) {
      const x = i * dx;
      if (i > 0 && Math.floor(x / every) !== Math.floor((x - dx) / every)) lvl -= 0.08;
      let v = lvl - 0.0002 * x + 0.003 * (r() - 0.5);
      if (Math.floor(x / every) % 5 === 0 && x % every < 1) v += 3;
      y[i] = Math.max(v, -60);
    }
    timed(`dense events n=${n} every ${every} m`, writeSor(base(y, dx, 10)));
  }
  assert.throws(() => parseSor(writeSor(base(new Float32Array(MAX_SAMPLES + 1).fill(-20), 0.1, 10))), (e: unknown) => e instanceof SorParseError && /too many samples/.test(e.message));
});

test('worst-case noise: white noise, noise over a slope, and a clipped floor', () => {
  const r = rng(4);
  for (const [n, pulse, dx] of [[65536, 10, 0.25], [MAX_SAMPLES, 10, 0.25], [262144, 100, 0.5]] as const) {
    const w = new Float32Array(n).map(() => -20 - 40 * r());
    timed(`white noise n=${n}`, writeSor(base(w, dx, pulse)));
    const s = new Float32Array(n).map((_, i) => Math.max(-65, -20 - 0.0002 * i * dx + 5 * (r() - 0.5)));
    timed(`noisy slope n=${n}`, writeSor(base(s, dx, pulse)));
  }
});
