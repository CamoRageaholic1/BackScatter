/**
 * What real files do that a written one does not, on simulated records only: a sample spacing that must not be shrunk (Noyes OFL250), a
 * front panel offset with no acquisition offset, and a level above 0 dB, which the format cannot hold and which turns over at 65,536.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SorFile, SorWriteInput } from '../src/contract.js';
import { parseSor, SorParseError } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { testConfig, testCtx } from './service-doubles.js';

const DX = 0.5, FPO_UNITS = 400, IOR = 1.4682;
/** 100 ps one way, in meters: 400 units are 8.17 m. */
const FPO = (FPO_UNITS * 1e-4 * 299.792458) / IOR / 1;
function gauss(seed: number) {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}
/** 2 km of record: fiber from -14 dB, reflections 9 dB high at the port, at 400 m and at the end at 1,000 m, all `late` meters after their events. */
function input(late = 0, over: Partial<SorWriteInput> = {}): SorWriteInput {
  const g = gauss(5), y = Array.from({ length: 4000 }, (_, i) => {
    const x = i * DX - late;
    if (x < 0) return -14 + 0.03 * g();
    if (x > 1003) return -45 + 1.5 * g();
    return -14.5 - x * 0.0003 + ([0, 400, 1000].some((p) => x >= p && x < p + 3) ? 9 : 0) + 0.03 * g();
  });
  const ev = (distanceM: number, isEnd = false) => ({ distanceM, spliceLossDb: 0.1, reflectanceDb: -45, slopeDbPerKm: 0.3, isEnd, kind: 'reflective' as const });
  return { wavelengthNm: 1310, pulseNs: 30, groupIndex: IOR, backscatterCoefDb: -79, spacingM: DX, samplesDb: y, averagingTimeS: 30, events: [ev(0), ev(400), ev(1000, true)], ...over } as SorWriteInput;
}
/** Change header fields of a written file, by their place in FxdParams, or raw samples. */
function patched(b: Uint8Array, f: { spacing?: number; range?: number; ao?: number; fpo?: number; raw?: (i: number, v: number) => number }): Uint8Array {
  const out = b.slice(), dv = new DataView(out.buffer), at = (name: string) => parseSor(b).blocks.find((x) => x.name === name)!.offset;
  const fx = at('FxdParams') + 10;
  if (f.ao !== undefined) dv.setInt32(fx + 8, f.ao, true);
  if (f.spacing !== undefined) dv.setUint32(fx + 20, Math.round(dv.getUint32(fx + 20, true) * f.spacing), true);
  if (f.range !== undefined) dv.setUint32(fx + 40, Math.round(dv.getUint32(fx + 40, true) * f.range), true);
  if (f.fpo !== undefined) dv.setInt32(fx + 48, f.fpo, true);
  if (f.raw) {
    const d = at('DataPts') + 8 + 12, n = dv.getUint32(at('DataPts') + 8, true);
    for (let i = 0; i < n; i++) dv.setUint16(d + 2 * i, f.raw(i, dv.getUint16(d + 2 * i, true)) & 0xffff, true);
  }
  return out;
}
const offset = (s: SorFile) => (s.data as SorFile['data'] & { offsetM: number }).offsetM;
const near = (a: number, b: number, tol: number, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} vs ${b}`);

describe('Noyes OFL250: the spacing', () => {
  const ofl = writeSor(input(0, { supplier: { mainframeId: 'OFL250' } }));
  it('is left alone when the record fits the range the file gives', () => {
    const s = parseSor(ofl);
    near(s.data.spacingM, DX, 1e-4);
    assert.ok(!s.warnings.some((w) => /1\/10/.test(w)));
  });
  it('is corrected by 1/10 when only that fits the range, and says so', () => {
    const s = parseSor(patched(ofl, { spacing: 10 }));
    near(s.data.spacingM, DX, 1e-4);
    assert.ok(s.warnings.some((w) => /1\/10/.test(w)));
  });
  it('is refused when neither fits: no distance could be trusted', () => {
    for (const range of [0, 0.4, 3, 40]) assert.throws(() => parseSor(patched(ofl, { range })), (e) => e instanceof SorParseError && /OFL250.*ten times.*range/.test(e.message), String(range));
  });
  it('of another OTDR is never touched, whatever the range says', () => {
    const b = writeSor(input());
    for (const range of [0, 0.1, 1, 10]) near(parseSor(patched(b, { range })).data.spacingM, DX, 1e-4);
  });
});

describe('a front panel offset with no acquisition offset', () => {
  it('counts when the reflections stand that far past their events', () => {
    const s = parseSor(patched(writeSor(input(FPO)), { fpo: FPO_UNITS }));
    near(offset(s), -FPO, 0.01);
  });
  it('one reflection is enough, and a 100 ns pulse as long as the offset too', () => {
    const one = input(FPO);
    assert.ok(Math.abs(offset(parseSor(patched(writeSor({ ...one, events: one.events!.slice(1, 2) }), { fpo: FPO_UNITS }))) + FPO) < 0.01);
    near(offset(parseSor(patched(writeSor({ ...one, pulseNs: 80 }), { fpo: FPO_UNITS }))), -FPO, 0.01);
  });
  it('does not count when the reflections stand at their events', () => assert.equal(offset(parseSor(patched(writeSor(input()), { fpo: FPO_UNITS }))), 0));
  it('is not used twice beside an acquisition offset', () => near(offset(parseSor(patched(writeSor(input(FPO)), { ao: -FPO_UNITS, fpo: FPO_UNITS }))), -FPO, 0.01));
  it('is named when no reflection shows whether it counts', () => {
    const s = parseSor(patched(writeSor(input(FPO, { events: [] })), { fpo: FPO_UNITS }));
    assert.equal(offset(s), 0);
    assert.ok(s.warnings.some((w) => /front panel offset of 8\.2 m/.test(w)), s.warnings.join('|'));
  });
});

describe('a level above 0 dB turns over at 65,536', () => {
  /** The level raised so that its first `m` meters lie above 0 dB, stored as an OTDR does it: modulo 65,536. */
  const raised = (up: number) => patched(writeSor(input()), { raw: (i, v) => (i < 3 ? 8_000 : v - Math.round(up * 1000)) });
  it('and is turned back: the record reads as the same one below 0 dB, and a warning says so', () => {
    const plain = parseSor(writeSor(input())), s = parseSor(raised(14.6));
    assert.ok(Array.from(s.data.samplesDb).filter((v) => v > 0).length > 500);
    for (let i = 3; i < 2000; i++) near(s.data.samplesDb[i]!, plain.data.samplesDb[i]! + 14.6, 0.002, `sample ${i}`);
    assert.ok(s.warnings.some((w) => /above 0 dB/.test(w)));
    assert.ok(!plain.warnings.some((w) => /above 0 dB/.test(w)));
  });
  it('a true floor near -65 dB stays, also right behind a strong start, with a lone spike in it, or clipped', () => {
    const g = gauss(9);
    const floor = (i: number) => 64_500 + Math.round(400 * g()) + (i % 700 === 0 ? 300 : 0);
    const shapes: Array<[string, (i: number, v: number) => number]> = [
      ['after a break', (i, v) => (i < 1500 ? Math.max(0, v - 14_000) : Math.min(65_535, floor(i)))],
      ['a spike to -20 dB in it', (i, v) => (i < 1500 ? Math.max(0, v - 14_000) : i === 2500 ? 20_000 : Math.min(65_535, floor(i)))],
      ['an echo to -2 dB in it', (i, v) => (i < 1500 ? Math.max(0, v - 14_000) : i >= 2500 && i < 2506 ? 2_000 : Math.min(65_535, floor(i)))],
      ['clipped at the bottom', (i, v) => (i < 1500 ? Math.max(0, v - 14_000) : 65_535)],
      ['a fill value in the first sample', (i, v) => (i === 0 ? 56_650 : i < 1500 ? Math.max(0, v - 14_000) : Math.min(65_535, floor(i)))],
      ['clipped, with an echo', (i, v) => (i < 1500 ? Math.max(0, v - 14_000) : i >= 2500 && i < 2506 ? 2_000 : 65_535)],
    ];
    for (const [name, raw] of shapes) {
      const s = parseSor(patched(writeSor(input()), { raw }));
      assert.ok(Array.from(s.data.samplesDb.slice(1500)).every((v) => v < 0), name);
      assert.ok(s.data.samplesDb[0]! <= 0 && !s.warnings.some((w) => /above 0 dB/.test(w)), name);
    }
  });
});

describe('the answer', () => {
  it('an OFL250 file as the OTDR writes it reaches the length its own end marker gives: no break', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig()));
    const file = patched(writeSor(input(FPO, { supplier: { mainframeId: 'OFL250' }, events: input().events!.filter((e) => e.distanceM !== 400) })), { fpo: FPO_UNITS });
    const { stored } = await analyzeBytes(ctx, file, 'x.sor');
    near(stored.trace.endM!, 1000, 3);
    const at = async (m: number) => (await findFault(ctx, { traceId: stored.id, expectedLengthM: m - (stored.trace.launch.xM ?? 0) })).continuity;
    assert.equal(await at(1000), 'reaches');
    assert.equal(await at(1500), 'break');
  });
});
