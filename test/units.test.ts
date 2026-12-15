// Feet or meters for everything the server writes: the formatter (shared table with the page), the
// setting, the REST endpoints (query and body), CSV and PDF, the CLI and the MCP tools. Simulated plant only.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { TraceStore } from '../src/store.js';
import { callTool, getTool, jsonSchemaFor } from '../src/tools/defs.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, makeAnalyzer } from '../src/tools/service.js';
import { currentUnits, fmtDist, formatDistance, parseUnits, reunitText, withUnits } from '../src/units.js';
import { ctxOver } from './service-doubles.js';

// ── the formatter: one table, checked against src/units.ts and the page (app.js, between its format markers) ──

type PageFormat = { formatDistance: (m: number, unit: 'ft' | 'm', withMiles?: boolean) => string };
let pageFormat: PageFormat | null = null;
/** The page's <format> block, loaded on first use inside a test (so a missing marker fails that test). */
function pageFmt(): PageFormat {
  if (pageFormat) return pageFormat;
  const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
  const marked = /\/\/ <format>([\s\S]*?)\/\/ <\/format>/.exec(js);
  assert.ok(marked, 'format markers in app.js');
  pageFormat = new Function(`${marked[1]}\nreturn { formatDistance };`)() as PageFormat;
  return pageFormat;
}

type Row = [meters: number, unit: 'ft' | 'm', miles: boolean, text: string];
const TABLE: Row[] = [
  [1000, 'ft', false, '3,281 ft'],
  [4335.8, 'ft', false, '14,225 ft'],
  [10, 'ft', false, '32.8 ft'],
  [0, 'ft', false, '0.0 ft'],
  [30.4, 'ft', false, '99.7 ft'],
  [30.48, 'ft', false, '100 ft'],
  [-10, 'ft', false, '-32.8 ft'],
  [-0.001, 'ft', false, '0.0 ft'],
  [1609.344, 'ft', true, '5,280 ft (1.00 mi)'],
  [5000, 'ft', true, '16,404 ft (3.11 mi)'],
  [5000, 'ft', false, '16,404 ft'],
  [1000, 'ft', true, '3,281 ft'],
  [1e6, 'ft', true, '3,280,840 ft (621.37 mi)'],
  [0, 'm', false, '0.0 m'],
  [4335.84, 'm', false, '4,335.8 m'],
  [9999.94, 'm', false, '9,999.9 m'],
  [10000, 'm', false, '10.000 km'],
  [12345.678, 'm', false, '12.346 km'],
  [-12345.678, 'm', false, '-12.346 km'],
  [5000, 'm', true, '5,000.0 m'],
  [NaN, 'ft', false, '-'],
  [Infinity, 'm', false, '-'],
];

describe('distance formatter: src/units.ts and the page give the same text', () => {
  for (const [m, unit, miles, text] of TABLE) {
    it(`${m} m as ${unit}${miles ? ' with miles' : ''} is ${text}`, () => {
      assert.equal(formatDistance(m, unit, miles), text);
      assert.equal(pageFmt().formatDistance(m, unit, miles), text);
    });
  }
  it('1,000 random distances in both units and styles are identical', () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
    for (let i = 0; i < 1000; i++) {
      const m = (rnd() < 0.2 ? -1 : 1) * Math.pow(10, rnd() * 6 - 1.5);
      for (const unit of ['ft', 'm'] as const) for (const miles of [false, true]) assert.equal(formatDistance(m, unit, miles), pageFmt().formatDistance(m, unit, miles), `${m} ${unit} ${miles}`);
    }
  });
  it('the kept formatters give the text toLocaleString gives, number for number (halves, signed zero, the unit boundaries, 20,000 random)', () => {
    // src/units.ts keeps one Intl.NumberFormat per number of decimals; this is the per-call toLocaleString it replaced
    const fixedOld = (v: number, d: number) => {
      const s = v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
      return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
    };
    const old = (m: number, unit: 'ft' | 'm', miles: boolean): string => {
      if (!Number.isFinite(m)) return '-';
      if (unit === 'm') return Math.abs(m) >= 10000 ? fixedOld(m / 1000, 3) + ' km' : fixedOld(m, 1) + ' m';
      const ft = m / 0.3048, a = Math.abs(ft);
      let s = (Math.round(a * 10) / 10 < 100 ? fixedOld(ft, 1) : fixedOld(ft, 0)) + ' ft';
      if (miles && a >= 5280) s += ' (' + fixedOld(ft / 5280, 2) + ' mi)';
      return s;
    };
    const edges = [0, -0, 0.04, -0.04, 0.05, -0.05, 0.25, -0.25, 1.25, 2.5, 12.345, 30.46, 30.47, 99.95 * 0.3048, 9999.95, 9999.9999, 10000, 10000.0005, 1609.344, 1609.3, 123456.789, 1e6, -1e6, 399999.95, 400000, Number.MIN_VALUE, -Number.MIN_VALUE, 1e-9, -1e-9];
    let seed = 99;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
    // random magnitudes, and values on a decimal half (where rounding could differ), both signs
    const values = [...edges, ...Array.from({ length: 10000 }, () => (rnd() < 0.3 ? -1 : 1) * Math.pow(10, rnd() * 7 - 2)), ...Array.from({ length: 10000 }, () => (rnd() < 0.3 ? -1 : 1) * (Math.floor(rnd() * 2e6) + 0.5) / 1000)];
    for (const m of values) for (const unit of ['ft', 'm'] as const) for (const miles of [false, true]) assert.equal(formatDistance(m, unit, miles), old(m, unit, miles), `${m} ${unit} ${miles}`);
  });
  it('null and non-numbers are a dash; units are parsed strictly', () => {
    assert.equal(formatDistance(null, 'ft'), '-');
    assert.equal(parseUnits(' FT '), 'ft');
    assert.equal(parseUnits('m'), 'm');
    for (const bad of ['yards', '', 'km', undefined, 3, ['ft']]) assert.equal(parseUnits(bad), null);
  });
  it('the unit travels with the call, defaults to meters outside an entry point, and nests', async () => {
    assert.equal(currentUnits(), 'm');
    assert.equal(fmtDist(1000), '1,000.0 m');
    await withUnits('ft', async () => {
      await Promise.resolve();
      assert.equal(fmtDist(1000), '3,281 ft');
      assert.equal(withUnits('m', () => fmtDist(1000)), '1,000.0 m');
    });
  });
  it('text stored in meters at upload is re-written in the unit of the reader', () => {
    const w = 'The OTDR marked the end at 7,999.9 m (+/- 1.5 m); the range is 80.000 km; 0.19 dB/km, 1550 nm, 100 ns.';
    assert.equal(withUnits('m', () => reunitText(w)), 'The OTDR marked the end at 7,999.9 m (+/- 1.5 m); the range is 80.000 km; 0.19 dB/km, 1550 nm, 100 ns.');
    assert.equal(withUnits('ft', () => reunitText(w)), 'The OTDR marked the end at 26,246 ft (+/- 4.9 ft); the range is 262,467 ft; 0.19 dB/km, 1550 nm, 100 ns.');
  });
});

describe('DEFAULT_UNITS', () => {
  const env = { AUTH_MODE: 'local', LOG_LEVEL: 'silent' };
  it('defaults to feet, accepts ft or m in any case, refuses anything else', () => {
    assert.equal(loadConfig(env, { local: true }).defaultUnits, 'ft');
    assert.equal(loadConfig({ ...env, DEFAULT_UNITS: 'M' }, { local: true }).defaultUnits, 'm');
    assert.equal(loadConfig({ ...env, DEFAULT_UNITS: ' ft ' }, { local: true }).defaultUnits, 'ft');
    assert.equal(loadConfig({ ...env, DEFAULT_UNITS: '' }, { local: true }).defaultUnits, 'ft');
    assert.throws(() => loadConfig({ ...env, DEFAULT_UNITS: 'yards' }, { local: true }), /DEFAULT_UNITS/);
  });
});

// ── REST ──

const KEY = 'units-key-0123456789abcdef0123';
const auth = { authorization: `Bearer ${KEY}` };
// 1 km launch; a bad splice at 3,000 m (0.45 dB over the 0.3 dB limit); the far end at 8,000 m
const link = { elements: [
  { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len: 2000 }, { t: 'connector', loss: 0.45, refl: null },
  { t: 'fiber', len: 5000 }, { t: 'end', refl: -14.7 },
] };

async function appWith(extra: Record<string, string> = {}) {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...extra });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
type App = Awaited<ReturnType<typeof appWith>>;
async function upload(a: App, seed: number, query = ''): Promise<{ id: string; trace: Record<string, unknown> }> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces' + query, headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(simShot(link, { lambda: 1550, seed }).bytes) });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
const FT = /\d ft\b/;
const M = /\d m\b/;
/** the text, with the numbers named *_m removed from sight: only strings are looked at */
function words(v: unknown): string {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (typeof x === 'string') out.push(x);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(v);
  return out.join(' | ');
}
function pdfText(bytes: Buffer): string {
  const s = bytes.toString('latin1');
  let out = '';
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const from = m.index + m[0].length;
    const to = s.indexOf('endstream', from);
    let body = '';
    try { body = inflateSync(bytes.subarray(from, to)).toString('latin1'); } catch { continue; }
    for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) for (const h of tj[1].matchAll(/<([0-9a-f]*)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1');
    out += '\n';
  }
  return out;
}

describe('units on the REST API', () => {
  it('ask: the answer, next steps and gainer-free warnings are in feet by default and in meters when asked; the numbers do not change', async () => {
    const a = await appWith();
    try {
      const t = await upload(a, 3);
      const ask = (qs: string, body: Record<string, unknown> = {}) => a.inject({ method: 'POST', url: '/v1/ask' + qs, headers: auth, payload: { trace_id: t.id, note: '', expected_length_m: 8000, ...body } });
      const dflt = (await ask('')).json();
      const q = (await ask('?units=m')).json();
      const b = (await ask('', { units: 'm' })).json();
      const f = (await ask('?units=ft')).json();
      assert.match(dflt.answer, /\d ft \(\d\.\d\d mi\)/, 'feet by default, miles in the long style');
      assert.ok(!M.test(dflt.answer) && !M.test(words(dflt.nextSteps)), dflt.answer);
      assert.match(words(dflt.nextSteps), FT);
      assert.equal(dflt.answer, f.answer);
      for (const r of [q, b]) {
        assert.match(r.answer, /6,999\.\d m past the end of the launch cable \(the OTDR reads 7,999\.9 m/);
        assert.ok(!FT.test(r.answer) && !FT.test(words(r.nextSteps)));
        assert.match(words(r.nextSteps), M);
      }
      assert.deepEqual(q.fault, dflt.fault, 'JSON numbers are meters in both');
      assert.equal(q.finding.display_m, dflt.finding.display_m);
      assert.equal(q.finding.past_launch_m, dflt.finding.past_launch_m);
      assert.match(dflt.toolTrace.map((x: { summary: string }) => x.summary).join(' '), FT);
    } finally {
      await a.close();
    }
  });

  it('DEFAULT_UNITS=m changes the default; a request still wins', async () => {
    const a = await appWith({ DEFAULT_UNITS: 'm' });
    try {
      const t = await upload(a, 3);
      const body = { trace_id: t.id, note: '', expected_length_m: 8000 };
      const dflt = (await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: body })).json();
      assert.match(dflt.answer, /7,999\.9 m/);
      const ft = (await a.inject({ method: 'POST', url: '/v1/ask?units=ft', headers: auth, payload: body })).json();
      assert.match(ft.answer, /26,246 ft/);
      const st = (await a.inject({ method: 'GET', url: '/v1/status', headers: auth })).json();
      assert.equal(st.config.defaultUnits, 'm');
    } finally {
      await a.close();
    }
  });

  it('grading text, trace warnings and quality follow the unit', async () => {
    const a = await appWith();
    try {
      const t = await upload(a, 3);
      const grade = async (u: string) => (await a.inject({ method: 'POST', url: `/v1/traces/${t.id}/grade`, headers: auth, payload: { units: u } })).json();
      const gf = await grade('ft');
      const gm = await grade('m');
      assert.match(gf.grade.summary, /splice loss at 9,843 ft 0\.45 dB/);
      assert.match(gm.grade.summary, /splice loss at 3,000\.3 m 0\.45 dB/);
      assert.match(words(gf.grade.reasons), FT);
      assert.match(words(gm.grade.reasons), M);
      assert.deepEqual(gf.grade.events.map((e: { eventId: string }) => e.eventId), gm.grade.events.map((e: { eventId: string }) => e.eventId));
      assert.equal(gf.span.lengthM, gm.span.lengthM, 'JSON stays in meters');
      const span = (g: { span: { steps: Array<{ step: string; note: string }> } }) => g.span.steps.find((s) => s.step === 'Span length (display)')!.note;
      assert.match(span(gf), /ft - .* ft/);
      assert.match(span(gm), /m - .* m/);
      const launchNote = (u: string) => a.inject({ method: 'GET', url: `/v1/traces/${t.id}?units=${u}`, headers: auth }).then((r) => r.json().trace.launch.note as string);
      assert.match(await launchNote('ft'), /3,281 ft/);
      assert.match(await launchNote('m'), /1,000\.0 m/);
      const upM = await upload(a, 5, '?units=m');
      assert.match((upM.trace.launch as { note: string }).note, /m, is at a typical launch-cable length \(100\.0 m to 2,000\.0 m\)/);
    } finally {
      await a.close();
    }
  });

  it('compare and cable text follow the unit', async () => {
    const a = await appWith();
    try {
      const x = await upload(a, 3);
      const y = await upload(a, 4);
      const cmp = async (u: string) => (await a.inject({ method: 'POST', url: `/v1/compare?units=${u}`, headers: auth, payload: { kind: 'baseline', a: x.id, b: y.id } })).json();
      const cf = await cmp('ft');
      const cm = await cmp('m');
      assert.match(cf.result.end.note, /Both end at the same place \(26,246 ft; difference 0\.0 ft/);
      assert.match(cm.result.end.note, /Both end at the same place \(7,999\.9 m; difference 0\.0 m/);
      assert.equal(cf.result.end.currentEndM, cm.result.end.currentEndM);
      const cab = async (u: string) => (await a.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [x.id, y.id], units: u } })).json();
      const kf = await cab('ft');
      const km = await cab('m');
      assert.match(words(kf.summary.steps), /median 22,96\d ft/);
      assert.match(words(km.summary.steps), /median 6,999\.\d m/);
      assert.match(words(kf.grades), /9,843 ft/);
      assert.equal(kf.summary.rows[0].lengthM, km.summary.rows[0].lengthM);
    } finally {
      await a.close();
    }
  });

  it('CSV headers and values, the fiber PDF and the cable files follow the unit', async () => {
    const a = await appWith();
    try {
      const x = await upload(a, 3);
      const y = await upload(a, 4);
      const csv = async (u: string | null) => (await a.inject({ method: 'GET', url: `/v1/traces/${x.id}/events.csv${u ? '?units=' + u : ''}`, headers: auth })).body.split('\r\n');
      const [hf, , rf] = [await csv(null), await csv('ft'), await csv('ft')].map((r) => r);
      assert.match(hf[0], /,distance_ft,/);
      assert.match((await csv('m'))[0], /,distance_m,/);
      const col = (rows: string[], i: number) => rows[i].split(',')[hf[0].split(',').indexOf('distance_ft')];
      const mRows = await csv('m');
      assert.ok(Math.abs(Number(col(rf, 2)) * 0.3048 - Number(col(mRows, 2))) < 0.01, 'the same distance, converted');
      assert.match(rf[2], /splice loss 0\.450 dB limit 0\.300 fail/);
      // a check measured in meters is written in the unit of the file
      const lens = (await csv('ft')).find((r) => /launch/.test(r) || /cord/.test(r));
      assert.ok(lens !== undefined);
      const cabCsv = async (u: string) => (await a.inject({ method: 'POST', url: `/v1/cable/report.csv?units=${u}`, headers: auth, payload: { trace_ids: [x.id, y.id] } })).body.split('\r\n');
      assert.match((await cabCsv('ft'))[0], /,length_ft,.*,worst_event_ft,.*,fault_ft,/);
      assert.match((await cabCsv('m'))[0], /,length_m,.*,worst_event_m,.*,fault_m,/);
      assert.match((await cabCsv('ft'))[1], /,22965\.\d\d,/);
      assert.match((await cabCsv('m'))[1], /,6999\.\d\d,/);
      const pdf = async (u: string) => a.inject({ method: 'GET', url: `/v1/traces/${x.id}/report.pdf?units=${u}`, headers: auth });
      const pf = await pdf('ft');
      const pm = await pdf('m');
      assert.equal(pf.statusCode, 200);
      assert.equal(pf.rawPayload.subarray(0, 5).toString(), '%PDF-');
      const tf = pdfText(pf.rawPayload);
      const tm = pdfText(pm.rawPayload);
      assert.match(tf, /Distance \(ft\)/);
      assert.match(tm, /Distance \(m\)/);
      assert.match(tf, /display feet at the IOR/);
      assert.match(tm, /display meters at the IOR/);
      assert.match(tf, /26,246 ft/, 'the range and the fault in feet');
      const cpdf = async (u: string) => pdfText((await a.inject({ method: 'POST', url: `/v1/cable/report.pdf?units=${u}`, headers: auth, payload: { trace_ids: [x.id, y.id] } })).rawPayload);
      assert.match(await cpdf('ft'), /Length \(ft\)/);
      assert.match(await cpdf('m'), /Length \(m\)/);
      // the .sor export keeps its data whatever the unit
      const sor = (u: string) => a.inject({ method: 'GET', url: `/v1/traces/${x.id}/labeled.sor?units=${u}`, headers: auth });
      assert.equal(Buffer.compare((await sor('ft')).rawPayload, (await sor('m')).rawPayload), 0);
    } finally {
      await a.close();
    }
  });

  it('a bad unit is a 400 with a clear message, in the query and in the body, on every endpoint that takes it', async () => {
    const a = await appWith();
    try {
      const x = await upload(a, 3);
      const y = await upload(a, 4);
      const t = `/v1/traces/${x.id}`;
      const cases: Array<[string, string, Record<string, unknown> | undefined]> = [
        ['POST', '/v1/ask?units=yards', { trace_id: x.id }],
        ['POST', '/v1/ask', { trace_id: x.id, units: 'yards' }],
        ['POST', `${t}/grade?units=meters`, {}],
        ['POST', `${t}/grade`, { units: 'inch' }],
        ['GET', `${t}/quality?units=km`, undefined],
        ['GET', `${t}/events.csv?units=`, undefined],
        ['GET', `${t}/report.pdf?units=feet`, undefined],
        ['GET', `${t}/labeled.sor?units=x`, undefined],
        ['GET', `${t}?units=x`, undefined],
        ['POST', '/v1/compare?units=x', { kind: 'baseline', a: x.id, b: y.id }],
        ['POST', '/v1/cable', { trace_ids: [x.id, y.id], units: 'x' }],
        ['POST', '/v1/cable/report.csv?units=x', { trace_ids: [x.id, y.id] }],
        ['POST', '/v1/cable/report.pdf?units=ft&units=m', { trace_ids: [x.id, y.id] }],
      ];
      for (const [method, url, payload] of cases) {
        const r = await a.inject({ method: method as 'GET' | 'POST', url, headers: auth, ...(payload ? { payload } : {}) });
        assert.equal(r.statusCode, 400, `${method} ${url}: ${r.body}`);
        assert.equal(r.json().error.code, 'invalid_units', `${method} ${url}`);
        assert.match(r.json().error.message, /units must be "ft" or "m"/);
      }
      const form = await a.inject({ method: 'POST', url: '/v1/ask', headers: { ...auth, 'content-type': 'multipart/form-data; boundary=zz' }, payload: '--zz\r\ncontent-disposition: form-data; name="units"\r\n\r\nyards\r\n--zz\r\ncontent-disposition: form-data; name="file"; filename="a.sor"\r\ncontent-type: application/octet-stream\r\n\r\nxx\r\n--zz--\r\n' });
      assert.equal(form.statusCode, 400, form.body);
      assert.equal(form.json().error.code, 'invalid_units');
    } finally {
      await a.close();
    }
  });

  it('the OpenAPI document lists the units parameter', async () => {
    const a = await appWith();
    try {
      const doc = (await a.inject({ method: 'GET', url: '/openapi.json', headers: auth })).json();
      for (const [path, method] of [['/v1/ask', 'post'], ['/v1/traces/{id}/grade', 'post'], ['/v1/compare', 'post'], ['/v1/cable', 'post'], ['/v1/traces/{id}/events.csv', 'get'], ['/v1/traces/{id}/report.pdf', 'get'], ['/v1/cable/report.csv', 'post']]) {
        const params = doc.paths[path][method].parameters as Array<{ name: string }>;
        assert.ok(params.some((p) => p.name === 'units'), `${method} ${path}`);
      }
    } finally {
      await a.close();
    }
  });
});

// ── MCP tools and the CLI ──

async function withService<T>(extra: Record<string, string>, fn: (ctx: Parameters<typeof analyzeBytes>[0], id: string) => Promise<T>): Promise<T> {
  const config = loadConfig({ AUTH_MODE: 'local', LOG_LEVEL: 'silent', ...extra }, { local: true });
  const deps = defaultDeps(config);
  const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 10, maxBytes: 64 * 1024 * 1024, persistDir: null, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  try {
    const ctx = ctxOver(config, store, deps, 'u');
    const { stored } = await analyzeBytes(ctx, simShot(link, { lambda: 1550, seed: 3 }).bytes, 'u.sor');
    return await fn(ctx, stored.id);
  } finally {
    store.close();
    await deps.close?.();
  }
}

describe('units in the tools (MCP)', () => {
  it('a tool takes units; the default is the server setting; the numbers stay in meters; the agent cannot choose', async () => {
    await withService({}, async (ctx, id) => {
      const ff = await callTool('find_fault', { trace_id: id }, ctx, 'mcp');
      const fm = await callTool('find_fault', { trace_id: id, units: 'm' }, ctx, 'mcp');
      assert.ok(ff.ok && fm.ok);
      assert.match(ff.output.summary, /26,246 ft \(4\.97 mi\) on the OTDR, 22,96\d ft \(4\.35 mi\) past the launch cable \(\+\/- 33\.5 ft\)/);
      assert.match(fm.output.summary, /7,999\.9 m on the OTDR, 6,999\.\d m past the launch cable \(\+\/- 10\.2 m\)/);
      assert.deepEqual(ff.output.data.finding, fm.output.data.finding);
      assert.match(words(ff.output.data.next_steps), FT);
      assert.match(words(fm.output.data.next_steps), M);
      const bad = await callTool('find_fault', { trace_id: id, units: 'yards' }, ctx, 'mcp');
      assert.ok(!bad.ok && /units must be "ft" or "m"/.test(bad.error));
      const model = await callTool('find_fault', { trace_id: id, units: 'm' }, ctx, 'agent');
      assert.ok(model.ok && /26,246 ft/.test(model.output.summary), 'the user\'s unit, not the model\'s');
      const gr = await callTool('grade_trace', { trace_id: id, units: 'm' }, ctx, 'mcp');
      assert.ok(gr.ok && /3,000\.3 m/.test(gr.output.summary), gr.ok ? gr.output.summary : '');
      const an = await callTool('analyze_trace', { trace_id: id, units: 'ft' }, ctx, 'mcp');
      assert.ok(an.ok && /26,246 ft/.test(an.output.summary));
      const props = (s: 'mcp' | 'agent') => Object.keys((jsonSchemaFor(getTool('find_fault')!, s, ctx.config).properties ?? {}) as object);
      assert.ok(props('mcp').includes('units'));
      assert.ok(!props('agent').includes('units'), 'the model is not offered it');
    });
  });

  it('DEFAULT_UNITS=m makes meters the tool default', async () => {
    await withService({ DEFAULT_UNITS: 'm' }, async (ctx, id) => {
      const r = await callTool('find_fault', { trace_id: id }, ctx, 'mcp');
      assert.ok(r.ok && /7,999\.9 m on the OTDR/.test(r.output.summary));
    });
  });
});

describe('units in the CLI', () => {
  const cli = join(process.cwd(), 'src/cli.ts');
  /** bsx as a child process, so its stdout is its own */
  function run(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
    return new Promise((resolve) => {
      execFile(process.execPath, ['--import', 'tsx', cli, ...argv], { env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), AUTH_MODE: 'local', AI_PROVIDER: 'off', LOG_LEVEL: 'silent', ...env }, timeout: 60000 }, (e, out, err) => {
        resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out, err });
      });
    });
  }
  it('--units picks feet or meters for analyze and ask; the default is feet; --json numbers stay in meters', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-units-'));
    const file = join(dir, 'u.sor');
    writeFileSync(file, simShot(link, { lambda: 1550, seed: 3 }).bytes);
    try {
      const dflt = (await run(['analyze', file])).out;
      const ft = (await run(['analyze', file, '--units', 'ft'])).out;
      const m = (await run(['analyze', file, '--units=m'])).out;
      assert.equal(dflt, ft);
      assert.match(ft, /x ft/);
      assert.match(ft, /26,246 ft/);
      assert.match(m, /x m/);
      assert.match(m, /7,999\.9 m/);
      assert.ok(!/26,246 ft/.test(m));
      const askFt = (await run(['ask', file, 'no note', '--expected', '7000'])).out;
      const askM = (await run(['ask', file, 'no note', '--expected', '7000', '--units', 'm'])).out;
      assert.match(askFt, /finding .* at 9,84\d ft \(1\.86 mi\) on the OTDR, 6,56\d ft \(1\.24 mi\) past the launch/);
      assert.match(askM, /finding .* at 3,000\.\d m on the OTDR, 2,000\.\d m past the launch/);
      assert.match(askM, /next .*2,000\.\d m/);
      const json = JSON.parse((await run(['ask', file, 'x', '--expected', '7000', '--units', 'ft', '--json'])).out);
      assert.equal(Math.round(json.finding.display_m), 3000, "JSON stays in meters");
      assert.match(json.answer, /ft/);
      // DEFAULT_UNITS is the default
      assert.match((await run(['analyze', file], { DEFAULT_UNITS: 'm' })).out, /7,999\.9 m/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('a bad --units exits 2 with a clear message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-units-'));
    const file = join(dir, 'u.sor');
    writeFileSync(file, simShot(link, { lambda: 1550, seed: 3 }).bytes);
    try {
      const r = await run(['analyze', file, '--units', 'yards']);
      assert.equal(r.code, 2);
      assert.match(r.err, /--units must be "ft" or "m"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
