/**
 * The range of a fiber's end is the same on every surface (R1), for a break and for a cannot-tell answer, and the cable
 * batch grades a cannot-tell fiber the way /v1/ask answers it. Real instrument files (test/fixtures/sor).
 *
 *  A  the cable PDF of a fiber with a launch cable shows the range sentence, which a long "Ends at ..." reason used to cut off
 *  B  a cannot-tell answer carries the range on the fiber CSV and PDF, and its words say the far side its fields give
 *  B2 the cable batch does not grade a cannot-tell fiber "ends short (break)": it is unknown, flagged, not graded
 *  C  MCP find_fault says the far side of a cannot-tell answer in words, from the same source as the PDF and the cable
 *  D  a fiber shot at another IOR setting: the cable judges its status and its range at the one scaled expected end
 *  E  a fiber /v1/ask calls a break is never a PASS in the cable (grade, CSV result and status), whatever the partners' pulses
 *  F  the same with no expected length: a short fiber among wide-pulse fibers is short and FAIL against the consensus length
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { callTool } from '../src/tools/defs.js';
import { analyzeBytes } from '../src/tools/service.js';
import { writeSor } from '../src/sor/write.js';
import { KEY, testConfig, testCtx } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const fixture = (n: string) => readFileSync(new URL(`./fixtures/sor/${n}`, import.meta.url));
const E3 = 'example3-anritsu-accessmastermt9085.sor';
const M200 = 'M200_Sample_005_S13.sor';
const E1 = 'example1-noyes-ofl280.sor';
const E1_FAST = 'example1-noyes-ofl280-fastreporter-save.sor';
const FAR = 'The fiber may run on as far as 8,157.6 m past the end of the launch cable.';

/** The text of a PDF: every Flate stream inflated, every TJ / Tj hex string decoded. */
function pdfText(b: Uint8Array): string {
  const s = Buffer.from(b).toString('latin1');
  const out: string[] = [];
  const re = /\/Length (\d+)\s*\/Filter \/FlateDecode\s*>>\s*stream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const raw = inflateSync(Buffer.from(b.subarray(start, start + Number(m[1])))).toString('latin1');
    const hex = (h: string) => Buffer.from(h.length % 2 ? h + '0' : h, 'hex').toString('latin1');
    for (const t of raw.matchAll(/\[((?:<[0-9a-fA-F]*>|[-\d.\s])*)\]\s*TJ/g)) out.push([...t[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => hex(x[1])).join(''));
    for (const t of raw.matchAll(/<([0-9a-fA-F]*)>\s*Tj/g)) out.push(hex(t[1]));
  }
  return out.join('\n');
}

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
let close: () => Promise<void>;
const ids: Record<string, string> = {};

before(async () => {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000' });
  const deps = defaultDeps(config);
  app = await buildApp({ config, deps, logger: false });
  close = async () => {
    await app.close();
    await deps.close?.();
  };
  for (const f of [E3, M200, E1, E1_FAST]) {
    const r = await app.inject({ method: 'POST', url: `/v1/traces?name=${f}`, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: fixture(f) });
    assert.equal(r.statusCode, 201, r.body);
    ids[f] = r.json().id;
  }
});
after(async () => close());

const ask = async (id: string, expected: number) =>
  (await app.inject({ method: 'POST', url: '/v1/ask?units=m', headers: auth, payload: { trace_id: id, expected_length_m: expected, deterministic_only: true } })).json();

function csvRows(body: string): Array<Record<string, string>> {
  const [head, ...rows] = body.trim().split(/\r?\n/);
  const cols = head.split(',');
  return rows.map((r) => {
    const cells: string[] = [];
    let cur = '';
    let q = false;
    for (const ch of r) {
      if (ch === '"') q = !q;
      else if (ch === ',' && !q) { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']));
  });
}

describe('A: the cable PDF keeps the range sentence of a fiber with a launch cable', () => {
  it('example3 with M200, expected 8369 m: "may run on as far as 8,157.6 m past the end of the launch cable" is in the PDF', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/cable/report.pdf?units=m', headers: auth, payload: { trace_ids: [ids[E3], ids[M200]], expected_length_m: 8369 } });
    assert.equal(r.statusCode, 200);
    const text = pdfText(r.rawPayload);
    assert.match(text, /Ends at 6,974\.0 m past the end of the launch cable/, 'the long reason is still there');
    assert.ok(text.includes('may run on as far as 8,157.6 m past the end of the launch cable'), text.slice(text.indexOf('Fibers')));
    // the same sentence /v1/ask gives for that fiber
    assert.ok((await ask(ids[E3], 8369)).grade.summary.includes('may run on as far as 8,157.6 m past the end of the launch cable'));
  });
});

describe('B: a cannot-tell answer says its range on every surface', () => {
  it('example3 at 7323 m: the words say the far side the fields give, and so do the fiber CSV and PDF', async () => {
    const a = await ask(ids[E3], 7323);
    assert.equal(a.finding.continuity, 'cannot_tell');
    assert.equal(a.grade, null);
    // the fields: OTDR scale, the +/- included
    assert.ok(Math.abs(a.finding.range_to_m - 9178.5) < 0.06, String(a.finding.range_to_m));
    // the words: past the launch cable, without the +/- (the unresolved branch's sentence)
    assert.ok(a.answer.includes('may run on as far as 8,157.6 m past the end of the launch cable'), a.answer);
    assert.ok(a.answer.includes('does not fall to the noise floor until 8,177.0 m past the end of the launch cable'), a.answer);
    // the fiber CSV: the end row carries the same fields as the answer
    const csv = csvRows((await app.inject({ method: 'GET', url: `/v1/traces/${ids[E3]}/events.csv?units=m&expected_length_m=7323`, headers: auth })).body);
    const end = csv.filter((r) => r.type === 'end');
    assert.equal(end.length, 1);
    assert.ok(Math.abs(Number(end[0].range_from_m) - a.finding.range_from_m) < 0.06, JSON.stringify(end[0]));
    assert.ok(Math.abs(Number(end[0].range_to_m) - a.finding.range_to_m) < 0.06, JSON.stringify(end[0]));
    assert.equal(csv.filter((r) => r.type !== 'end').every((r) => r.range_from_m === '' && r.range_to_m === ''), true);
    // the fiber PDF says the far side
    const pdf = pdfText((await app.inject({ method: 'GET', url: `/v1/traces/${ids[E3]}/report.pdf?units=m&expected_length_m=7323`, headers: auth })).rawPayload);
    assert.ok(pdf.includes(FAR), pdf);
    assert.doesNotMatch(pdf, /FAIL|checks pass/);
    // and the cable carries the same fields on the row
    const cab = (await app.inject({ method: 'POST', url: '/v1/cable?units=m', headers: auth, payload: { trace_ids: [ids[E3], ids[M200]], expected_length_m: 7323 } })).json();
    const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === ids[E3]);
    assert.ok(Math.abs(row.rangeFromM - a.finding.range_from_m) < 0.06 && Math.abs(row.rangeToM - a.finding.range_to_m) < 0.06, JSON.stringify(row));
    assert.ok(cab.grades[ids[E3]].reasons.includes(FAR), JSON.stringify(cab.grades[ids[E3]].reasons));
  });
});

describe('B2: the cable batch reads the same continuity as /v1/ask', () => {
  it('example3 at 7323 m in a cable: unknown, flagged, not graded, never short or a break', async () => {
    const cab = (await app.inject({ method: 'POST', url: '/v1/cable?units=m', headers: auth, payload: { trace_ids: [ids[E3], ids[M200]], expected_length_m: 7323 } })).json();
    const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === ids[E3]);
    assert.equal(row.status, 'unknown');
    assert.ok(row.flags.includes('far-end-not-confirmed'));
    const g = cab.grades[ids[E3]];
    assert.equal(g.notGraded, true);
    assert.equal(g.continuity, 'cannot_tell');
    assert.doesNotMatch(JSON.stringify(g), /ends short|\(break\)/);
    // the answer for the same fiber at the same length agrees
    assert.equal((await ask(ids[E3], 7323)).finding.continuity, 'cannot_tell');
    // a cannot-tell fiber is not counted as a fault in the cable (faultM / "fault located")
    const csv = csvRows((await app.inject({ method: 'POST', url: '/v1/cable/report.csv?units=m', headers: auth, payload: { trace_ids: [ids[E3], ids[M200]], expected_length_m: 7323 } })).body);
    const mine = csv.find((r) => r.file === E3);
    assert.ok(mine);
    assert.equal(mine!.fault_m, '');
    assert.notEqual(mine!.result, 'pass');
    assert.notEqual(mine!.result, 'fail');
  });

  it('example1 and its fastreporter copy, no expected length: the fiber /v1/ask cannot tell is unknown, not short', async () => {
    const cab = (await app.inject({ method: 'POST', url: '/v1/cable?units=m', headers: auth, payload: { trace_ids: [ids[E1], ids[E1_FAST]] } })).json();
    const exp = cab.summary.expected.lengthM as number;
    assert.equal(cab.summary.expected.how, 'longest-group');
    for (const id of [ids[E1], ids[E1_FAST]]) {
      const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === id);
      const c = (await ask(id, exp)).finding.continuity;
      if (c === 'cannot_tell') {
        assert.equal(row.status, 'unknown', id);
        assert.ok(row.flags.includes('far-end-not-confirmed'));
        assert.doesNotMatch(JSON.stringify(cab.grades[id]), /ends short|\(break\)/);
      } else {
        assert.notEqual(row.status, 'unknown', id);
      }
    }
    // the file the answer calls cannot tell is there, so this test cannot pass by skipping both branches
    assert.equal((await ask(ids[E1], exp)).finding.continuity, 'cannot_tell');
  });
});

const dataOf = (r: unknown): Record<string, unknown> => (r as { output: { data: Record<string, unknown> } }).output.data;

describe('C: MCP find_fault says the far side of a cannot-tell answer', () => {
  it('example3 at 7323 m: why_this_event carries "may run on as far as 8,157.6 m", and the fields say the same far side', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const { stored } = await analyzeBytes(ctx, new Uint8Array(fixture(E3)), E3);
    const r = await callTool('find_fault', { trace_id: stored.id, expected_length_m: 7323, units: 'm' }, ctx, 'mcp');
    assert.equal(r.ok, true);
    const out = dataOf(r) as { continuity: string; why_this_event: string; finding: { range_far_past_launch_m: number } };
    assert.equal(out.continuity, 'cannot_tell');
    assert.ok(out.why_this_event.includes('may run on as far as 8,157.6 m past the end of the launch cable'), out.why_this_event);
    assert.equal(out.finding.range_far_past_launch_m, 8157.6);
    // a break's why_this_event is unchanged: no range sentence is added to it
    const brk = await callTool('find_fault', { trace_id: stored.id, expected_length_m: 8369, units: 'm' }, ctx, 'mcp');
    assert.doesNotMatch(String(dataOf(brk).why_this_event), /may run on as far as/);
  });
});

/** One fiber's light, written at a given IOR setting (so the display distances scale with it); a reflective end at `endA` on the IOR_A scale. */
const IOR_A = 1.4;
const IOR_B = 1.52;
function iorFile(ior: number, endA: number, pulseNs: number): Uint8Array {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());
  const n = 40000;
  const s = IOR_A / ior, dx = 0.5 * s, endM = endA * s;
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = i * dx <= endM ? -5 - (0.2 * i * dx) / 1000 + 0.01 * gauss() : -45 + gauss();
  for (let i = 0; i < 5; i++) y[i] = 0;
  const w = Math.round(endM / dx);
  const top = -5 - (0.2 * endM) / 1000 + 12;
  for (let k = -1; k <= 6; k++) y[w + k] = Math.max(y[w + k], top - Math.abs(k) * 4);
  return writeSor({
    general: { cableId: 'C', fiberId: String(ior), comment: 'ior' }, wavelengthNm: 1550, pulseNs, groupIndex: ior, backscatterCoefDb: -81.9, averagingTimeS: 30, timestamp: 1700000000, spacingM: dx, samplesDb: y,
    events: [
      { distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' },
      { distanceM: endM, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' },
    ],
    eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: endM },
  });
}

describe('D: a fiber shot at another IOR setting is judged at one scaled expected end', () => {
  it('the odd file (IOR 1.40) among two at 1.52: the row names its expected end, and the status and range match /v1/ask there', async () => {
    const up = async (b: Uint8Array) => (await app.inject({ method: 'POST', url: '/v1/traces?name=i.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) })).json();
    const odd = await up(iorFile(IOR_A, 3000, 300));
    const h1 = await up(iorFile(IOR_B, 3500, 100));
    const h2 = await up(iorFile(IOR_B, 3501, 100));
    const k = IOR_A / IOR_B;
    let checked = 0;
    for (let x = 2800; x <= 3300; x += 25) {
      const cab = (await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [odd.id, h1.id, h2.id], expected_length_m: x } })).json();
      const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === odd.id);
      // no launch cable: the expected end on the odd trace's own scale is the expected length converted to its IOR
      assert.ok(Math.abs(row.expectedEndM - x / k) < 0.05, `x ${x}: expectedEndM ${row.expectedEndM} vs ${x / k}`);
      const a = (await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: odd.id, expected_length_m: Math.round(row.expectedEndM * 10) / 10, deterministic_only: true } })).json();
      const cabCont = row.status === 'unknown' ? 'cannot_tell' : row.status === 'short' ? 'break' : 'reaches';
      assert.equal(cabCont, a.finding.continuity, `x ${x}: cable ${row.status}, ask ${a.finding.continuity}`);
      if (row.rangeFromM !== undefined && a.finding.range_from_m !== undefined) {
        assert.ok(Math.abs(row.rangeFromM - a.finding.range_from_m) < 0.2 && Math.abs(row.rangeToM - a.finding.range_to_m) < 0.2, `x ${x}: cable [${row.rangeFromM},${row.rangeToM}] ask [${a.finding.range_from_m},${a.finding.range_to_m}]`);
      }
      checked++;
    }
    assert.equal(checked, 21);
  });

  it('with wide-pulse partners (3000 ns): a fiber /v1/ask calls a break is short, FAIL in the grade and fail in the CSV, graded at its own scaled length', async () => {
    const up = async (b: Uint8Array) => (await app.inject({ method: 'POST', url: '/v1/traces?name=i.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) })).json();
    const odd = await up(shotFile(1.4, 3000, 100, 'odd'));
    const ids2 = [odd.id, (await up(shotFile(1.52, 3500, 3000, 'h1'))).id, (await up(shotFile(1.52, 3501, 3000, 'h2'))).id];
    const body = { trace_ids: ids2, expected_length_m: 2900 };
    const cab = (await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: body })).json();
    const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === odd.id);
    const own = 2900 / (1.4 / 1.52);
    assert.ok(Math.abs(row.expectedEndM - own) < 0.05, String(row.expectedEndM));
    assert.equal((await ask(odd.id, Math.round(own * 10) / 10)).finding.continuity, 'break');
    assert.equal(row.status, 'short');
    assert.equal(cab.grades[odd.id].pass, false);
    assert.ok(Math.abs(cab.grades[odd.id].expected_length_m - own) < 0.05);
    const csv = csvRows((await app.inject({ method: 'POST', url: '/v1/cable/report.csv?units=m', headers: auth, payload: body })).body);
    assert.equal(csv.find((r) => r.fiber_id === 'odd')!.result, 'fail');
  });
});

/** A fiber written at a given IOR setting with its light ending at `endM` on its own display (fixed 0.5 m spacing), a reflective end. */
function shotFile(ior: number, endM: number, pulseNs: number, label: string): Uint8Array {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, rnd()))) * Math.cos(2 * Math.PI * rnd());
  const n = 40000, dx = 0.5;
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = i * dx <= endM ? -5 - (0.2 * i * dx) / 1000 + 0.01 * gauss() : -45 + gauss();
  for (let i = 0; i < 5; i++) y[i] = 0;
  const w = Math.round(endM / dx);
  const top = -5 - (0.2 * endM) / 1000 + 12;
  for (let k = -1; k <= 6; k++) y[w + k] = Math.max(y[w + k], top - Math.abs(k) * 4);
  return writeSor({
    general: { cableId: 'C', fiberId: label, comment: 'x' }, wavelengthNm: 1550, pulseNs, groupIndex: ior, backscatterCoefDb: -81.9, averagingTimeS: 30, timestamp: 1700000000, spacingM: dx, samplesDb: y,
    events: [
      { distanceM: 0, spliceLossDb: 0, reflectanceDb: -40, slopeDbPerKm: 0, isEnd: false, kind: 'reflective' },
      { distanceM: endM, spliceLossDb: 0, reflectanceDb: -14.7, slopeDbPerKm: 0.2, isEnd: true, kind: 'reflective' },
    ],
    eventSummary: { totalLossDb: 0, fiberStartM: 0, fiberLengthM: endM },
  });
}

describe('E: a fiber /v1/ask calls a break is a break in the cable, never a PASS', () => {
  const up = async (b: Uint8Array) => (await app.inject({ method: 'POST', url: '/v1/traces?name=i.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) })).json();
  /** One cable batch of an odd fiber (IOR 1.40) with two partners at IOR 1.52, over a run of expected lengths. */
  async function sweep(odd: { end: number; pulse: number }, partner: { end: number; pulse: number }, from: number, to: number, step: number): Promise<number> {
    const o = await up(shotFile(1.4, odd.end, odd.pulse, 'odd'));
    const h1 = await up(shotFile(1.52, partner.end, partner.pulse, 'h1'));
    const h2 = await up(shotFile(1.52, partner.end + 1, partner.pulse, 'h2'));
    const k = 1.4 / 1.52;
    let breaks = 0;
    for (let x = from; x <= to; x += step) {
      const body = { trace_ids: [o.id, h1.id, h2.id], expected_length_m: x };
      const cab = (await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: body })).json();
      const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === o.id);
      const g = cab.grades[o.id];
      const a = (await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: o.id, expected_length_m: Math.round((x / k) * 10) / 10, deterministic_only: true } })).json();
      if (a.finding.continuity !== 'break') continue;
      breaks++;
      assert.equal(row.status, 'short', `x ${x}`);
      assert.equal(g.pass, false, `x ${x}: ${g.summary}`);
      assert.match(g.summary, /^FAIL/);
      const csv = csvRows((await app.inject({ method: 'POST', url: '/v1/cable/report.csv?units=m', headers: auth, payload: body })).body);
      assert.equal(csv.find((r) => r.fiber_id === 'odd')!.result, 'fail', `x ${x}`);
      // the grade says which length it was made at: this fiber's own scale, the one /v1/ask is given
      assert.ok(Math.abs(g.expected_length_m - x / k) < 0.05, `x ${x}: graded at ${g.expected_length_m}, not ${x / k}`);
    }
    return breaks;
  }

  it('the odd fiber (IOR 1.40, 100 ns, light to 3000 m) with two wide-pulse partners (IOR 1.52, 3000 ns, 3500 m), expected 2825 to 3000', async () => {
    assert.ok((await sweep({ end: 3000, pulse: 100 }, { end: 3500, pulse: 3000 }, 2825, 3000, 25)) >= 5);
  });

  it('the odd fiber at 1000 ns, light to 8000 m, with two narrow partners (8500 m), expected 7770 to 7790', async () => {
    assert.ok((await sweep({ end: 8000, pulse: 1000 }, { end: 8500, pulse: 100 }, 7770, 7790, 10)) >= 2);
  });
});

describe('F: no expected length, the consensus length', () => {
  it('a 100 ns fiber ending at 3000 m with two 3000 ns fibers ending at 3500 and 3501 m (same IOR): short, FAIL, CSV fail', async () => {
    const up = async (b: Uint8Array) => (await app.inject({ method: 'POST', url: '/v1/traces?name=i.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) })).json();
    const odd = await up(shotFile(1.52, 3000, 100, 'odd'));
    const h1 = await up(shotFile(1.52, 3500, 3000, 'h1'));
    const h2 = await up(shotFile(1.52, 3501, 3000, 'h2'));
    const body = { trace_ids: [odd.id, h1.id, h2.id] };
    const cab = (await app.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: body })).json();
    // no length was given: the longest group is taken to reach the far end
    assert.equal(cab.summary.expected.how, 'longest-group');
    assert.ok(Math.abs(cab.summary.expected.lengthM - 3500) < 2, String(cab.summary.expected.lengthM));
    const row = cab.summary.rows.find((r: { traceId: string }) => r.traceId === odd.id);
    assert.equal(row.status, 'short');
    assert.equal(cab.grades[odd.id].pass, false);
    assert.match(cab.grades[odd.id].summary, /^FAIL/);
    // /v1/ask at that length agrees
    assert.equal((await ask(odd.id, cab.summary.expected.lengthM)).finding.continuity, 'break');
    const csv = csvRows((await app.inject({ method: 'POST', url: '/v1/cable/report.csv?units=m', headers: auth, payload: body })).body);
    assert.equal(csv.find((r) => r.fiber_id === 'odd')!.result, 'fail');
  });
});
