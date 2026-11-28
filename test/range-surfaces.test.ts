/**
 * The range of a fiber's end is the same on every surface (R1), for a break and for a cannot-tell answer, and the cable
 * batch grades a cannot-tell fiber the way /v1/ask answers it. Real instrument files (test/fixtures/sor).
 *
 *  A  the cable PDF of a fiber with a launch cable shows the range sentence, which a long "Ends at ..." reason used to cut off
 *  B  a cannot-tell answer carries the range on the fiber CSV and PDF, and its words say the far side its fields give
 *  B2 the cable batch does not grade a cannot-tell fiber "ends short (break)": it is unknown, flagged, not graded
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { KEY } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const fixture = (n: string) => readFileSync(new URL(`./fixtures/sor/${n}`, import.meta.url));
const E3 = 'example3-anritsu-accessmastermt9085.sor';
const M200 = 'M200_Sample_005_S13.sor';
const E1 = 'example1-noyes-ofl280.sor';
const E1_FAST = 'example1-noyes-ofl280-fastreporter-save.sor';
const FAR = 'The fiber may run on as far as 8,166.8 m past the end of the launch cable.';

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
  it('example3 with M200, expected 8369 m: "may run on as far as 8,166.8 m past the end of the launch cable" is in the PDF', async () => {
    const r = await app.inject({ method: 'POST', url: '/v1/cable/report.pdf?units=m', headers: auth, payload: { trace_ids: [ids[E3], ids[M200]], expected_length_m: 8369 } });
    assert.equal(r.statusCode, 200);
    const text = pdfText(r.rawPayload);
    assert.match(text, /Ends at 6,974\.0 m past the end of the launch cable/, 'the long reason is still there');
    assert.ok(text.includes('may run on as far as 8,166.8 m past the end of the launch cable'), text.slice(text.indexOf('Fibers')));
    // the same sentence /v1/ask gives for that fiber
    assert.ok((await ask(ids[E3], 8369)).grade.summary.includes('may run on as far as 8,166.8 m past the end of the launch cable'));
  });
});

describe('B: a cannot-tell answer says its range on every surface', () => {
  it('example3 at 7323 m: the words say the far side the fields give, and so do the fiber CSV and PDF', async () => {
    const a = await ask(ids[E3], 7323);
    assert.equal(a.finding.continuity, 'cannot_tell');
    assert.equal(a.grade, null);
    // the fields: OTDR scale, the +/- included
    assert.ok(Math.abs(a.finding.range_to_m - 9187.7) < 0.06, String(a.finding.range_to_m));
    // the words: past the launch cable, without the +/- (the unresolved branch's sentence)
    assert.ok(a.answer.includes('may run on as far as 8,166.8 m past the end of the launch cable'), a.answer);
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
