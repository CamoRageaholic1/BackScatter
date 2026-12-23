/**
 * What real files do that a written one does not, on simulated records only: a sample spacing that must not be shrunk (Noyes OFL250), a
 * front panel offset with no acquisition offset, and a level above 0 dB, which the format cannot hold and which turns over at 65,536.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import type { SorFile, SorWriteInput } from '../src/contract.js';
import { parseSor, SCALE_UNKNOWN, SCALE_UNKNOWN_ROW } from '../src/sor/parse.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault, noEventText } from '../src/tools/finding.js';
import { analyzeBytes, ServiceError } from '../src/tools/service.js';
import { addManualEvent, cable, compareTraces, gradeStored } from '../src/tools/workbench.js';
import { buildApp } from '../src/http/app.js';
import { sorWithEvents } from '../src/report/index.js';
import { analyzeTrace } from '../src/trace/analyze.js';
import { KEY, testConfig, testCtx } from './service-doubles.js';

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
/** The text of a PDF: every Flate stream inflated, every hex string decoded. */
function pdfText(b: Uint8Array): string {
  const s = Buffer.from(b).toString('latin1'), out: string[] = [];
  for (const m of s.matchAll(/\/Length (\d+)\s*\/Filter \/FlateDecode\s*>>\s*stream\n/g)) {
    const at = m.index + m[0].length, raw = inflateSync(Buffer.from(b.subarray(at, at + Number(m[1])))).toString('latin1');
    for (const t of raw.matchAll(/<([0-9a-fA-F]*)>/g)) out.push(Buffer.from(t[1]!, 'hex').toString('latin1'));
  }
  return out.join('');
}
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
  it('is marked as not known when neither fits, and the file is still read', () => {
    for (const range of [0, 0.4, 3, 40]) {
      const s = parseSor(patched(ofl, { range }));
      assert.equal(s.data.scaleUnknown, true, String(range));
      assert.ok(s.warnings.includes(SCALE_UNKNOWN));
    }
    assert.equal(parseSor(ofl).data.scaleUnknown, undefined);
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
      ['clipped, the record cut inside a late reflection', (i, v) => (i < 1500 ? Math.max(0, v - 7_000) : i >= 3990 ? 2_000 : 65_535)],
      ['clipped, and the signal comes back and stays (a folded shot)', (i, v) => (i < 1500 ? Math.max(0, v - 7_000) : i >= 3000 ? 2_000 : 65_535)],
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

describe('a file whose scale is not known', () => {
  const config = testConfig(), file = patched(writeSor(input(FPO, { supplier: { mainframeId: 'OFL250' } })), { fpo: FPO_UNITS, range: 3 });
  it('gives no event, no place and no grade, at any length and on every surface', async () => {
    const ctx = testCtx({}, defaultDeps(config));
    const { stored } = await analyzeBytes(ctx, file, 'x.sor');
    assert.deepEqual([stored.trace.endM, stored.trace.events.filter((e) => e.type !== 'front').length, stored.trace.warnings[0]], [null, 0, SCALE_UNKNOWN]);
    // (10 m lies inside every allowance at the front panel)
    for (const m of [undefined, 10, 1000, 9000]) {
      const f = await findFault(ctx, { traceId: stored.id, ...(m ? { expectedLengthM: m } : {}) }), g = (await gradeStored(stored, m ? { expected_length_m: m } : {})).grade;
      assert.deepEqual([f.outcome, f.grade, f.fiberEndPastLaunchM, f.confidence, f.continuity], ['no_event', null, null, 'low', m ? 'cannot_tell' : null], String(m));
      assert.deepEqual([g.pass, g.notGraded, g.summary, g.reasons[0]], [false, true, 'NOT GRADED: the scale of this trace is not known.', m ? g.reasons[0] : SCALE_UNKNOWN]);
      const said = [noEventText(stored.trace, null), ...f.nextSteps, ...f.warnings, ...stored.trace.warnings].join(' ');
      assert.doesNotMatch(said, /\d (m|ft|km)\b/, said);
      assert.match(said, /ten times off/);
    }
  });
  it('takes no event by hand and no comparison, and says why', async () => {
    const ctx = testCtx({}, defaultDeps(config));
    const { stored } = await analyzeBytes(ctx, file, 'x.sor'), { stored: good } = await analyzeBytes(ctx, writeSor(input()), 'y.sor');
    const refused = (e: unknown) => e instanceof ServiceError && e.status === 422 && /ten times off/.test(e.message);
    await assert.rejects(addManualEvent(ctx, stored.id, 400), refused);
    for (const [a, b] of [[stored.id, good.id], [good.id, stored.id]] as const) await assert.rejects(compareTraces(ctx, 'baseline', a, b), refused);
  });
  it('is not graded in a cable, and does not count for the length of the others', async () => {
    const ctx = testCtx({}, defaultDeps(config));
    const ids: string[] = [];
    for (const b of [file, writeSor(input()), writeSor(input(0, { averages: 5 }))]) ids.push((await analyzeBytes(ctx, b, 'x.sor')).stored.id);
    const c = await cable(ctx, { trace_ids: ids }), row = c.summary.rows.find((r) => r.traceId === ids[0])!, g = c.grades[ids[0]!] as { pass: boolean; notGraded?: true };
    assert.deepEqual([row.lengthM, g.pass, g.notGraded], [null, false, true]);
    assert.notEqual(row.status, 'short');
  });
  it('says in the cable list, its CSV and its PDF that its distances cannot be trusted, and gives no advice from the trace', async () => {
    const app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } });
    try {
      const headers = { authorization: `Bearer ${KEY}` }, ids: string[] = [];
      for (const b of [file, writeSor(input())]) ids.push((await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) })).json().id);
      for (const len of [{}, { expected_length_m: 1000 }]) {
        const send = async (url: string) => app.inject({ method: 'POST', url, headers, payload: { trace_ids: ids, ...len } });
        const g = (await send('/v1/cable')).json().grades[ids[0]!];
        assert.deepEqual([g.pass, g.notGraded, g.summary, g.reasons], [false, true, 'NOT GRADED: the scale of this trace is not known.', [SCALE_UNKNOWN_ROW]]);
        const csv = (await send('/v1/cable/report.csv')).body, line = csv.split('\n').find((l) => l.includes('cannot be trusted'));
        assert.ok(line, csv);
        assert.doesNotMatch(line, /longer range/);
        assert.match(pdfText((await send('/v1/cable/report.pdf')).rawPayload), /distances of this file cannot/);
      }
    } finally { await app.close(); }
  });
  it('is still there after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-scale-'));
    try {
      const cfg = testConfig({ PERSIST_DIR: dir }), start = () => buildApp({ config: cfg, deps: defaultDeps(cfg), logger: false, auditStream: { write: () => undefined } });
      const headers = { authorization: `Bearer ${KEY}` };
      let app = await start();
      const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: Buffer.from(file) });
      assert.ok(up.statusCode < 300, up.body);
      const id = up.json().id;
      await app.close();
      app = await start();
      const got = await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers }), list = await app.inject({ method: 'GET', url: '/v1/traces', headers });
      assert.equal(got.statusCode, 200, got.body);
      assert.match(got.body, /ten times off/);
      assert.match(list.body, new RegExp(id));
      const ask = await app.inject({ method: 'POST', url: '/v1/ask', headers, payload: { trace_id: id, expected_length_m: 1000, deterministic_only: true } });
      assert.deepEqual([ask.statusCode, ask.json().outcome, ask.json().finding, ask.json().grade], [200, 'no_event', null, null]);
      for (const f of ['report.pdf', 'events.csv', 'plot.png']) assert.equal((await app.inject({ method: 'GET', url: `/v1/traces/${id}/${f}`, headers })).statusCode, 200, f);
      await app.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a trace written back to a file reads the same', () => {
  const again = (b: Uint8Array) => { const a = parseSor(b), t = analyzeTrace(a); return [a, parseSor(sorWithEvents(a, t.events.filter((e) => e.type !== 'front')))] as const; };
  it('its samples, also those above 0 dB, its place and its spacing', () => {
    for (const b of [writeSor(input()), patched(writeSor(input()), { raw: (i, v) => (i < 3 ? 8_000 : v - 14_600) }), patched(writeSor(input(FPO)), { fpo: FPO_UNITS }),
      patched(writeSor(input(0, { supplier: { mainframeId: 'OFL250' } })), { spacing: 10 })]) {
      const [a, c] = again(b);
      assert.deepEqual(c.data.samplesDb, a.data.samplesDb);
      near(c.data.spacingM, a.data.spacingM, 1e-6);
      near(offset(c), offset(a), 0.01);
    }
  });
  it('and a scale that is not known stays not known', () => {
    const [a, c] = again(patched(writeSor(input(0, { supplier: { mainframeId: 'OFL250' } })), { range: 3 }));
    assert.deepEqual([a.data.scaleUnknown, c.data.scaleUnknown, analyzeTrace(c).endM], [true, true, null]);
  });
});
