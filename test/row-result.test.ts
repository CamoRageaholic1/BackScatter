/**
 * An event row is PASS only when every check of it was graded and passed; one FAIL makes it FAIL; else it is not graded. The rule is
 * written twice, on the server (PDF, CSV) and on the page: one table goes through both, and each surface is read on real grades.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { buildApp } from '../src/http/app.js';
import { eventResult, rowResult, type RowResult } from '../src/report/row-result.js';
import { defaultDeps } from '../src/tools/deps.js';
import { type FakeEl, loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

type C = { name: string; value: number | null; limit: number | null; unit: string; pass: boolean | null };
const c = (name: string, value: number | null, limit: number | null, pass: boolean | null, unit = 'dB'): C => ({ name, value, limit, unit, pass });
const REFL = c('reflectance', -45, -20, true);
const TABLE: Array<[string, C[], RowResult]> = [
  ['no check', [], null],
  ['all pass', [c('connector loss', 0.3, 0.75, true), REFL], 'pass'],
  ['nothing graded', [c('event loss', null, null, null)], 'not graded'],
  ['the loss over its limit and not graded', [c('connector loss', 7.84, 0.75, null), REFL], 'not graded'],
  ['a loss nobody could read', [c('event loss', null, 0.75, null), REFL], 'not graded'],
  ['a loss that reads as a gain', [c('event loss', -0.4, 0.75, null), REFL], 'not graded'],
  ['a reflectance that saturates', [c('connector loss', 0.3, 0.75, true), c('reflectance', null, -20, null)], 'not graded'],
  ['a check that fails, beside one left open', [c('connector loss', 7.84, 0.75, null), c('reflectance', -15, -20, false)], 'fail'],
];
const js = readFileSync(new URL('../src/web/static/app.js', import.meta.url), 'utf8');
const onPage = new Function(`${/ {2}function rowResult\(checks\) \{[\s\S]*?\n {2}\}/.exec(js)![0]}; return rowResult;`)() as typeof rowResult;

describe('what an event row says', () => {
  for (const [name, checks, want] of TABLE) it(`${want}: ${name}`, () => {
    assert.equal(rowResult(checks), want, 'server');
    assert.equal(onPage(checks), want, 'page');
    assert.equal(eventResult({ checks, pass: true }), want ?? 'pass', 'a result given beside the checks cannot lift them');
    assert.equal(eventResult({ checks, pass: false }), 'fail');
  });
});

const auth = { authorization: `Bearer ${KEY}` };
function pdfText(b: Buffer): string {
  const s = b.toString('latin1');
  let out = '';
  for (const m of s.matchAll(/stream\r?\n/g)) {
    const from = m.index + m[0].length;
    let body = '';
    try { body = inflateSync(b.subarray(from, s.indexOf('endstream', from))).toString('latin1'); } catch { continue; }
    for (const tj of body.matchAll(/\[([^\]]*)\]\s*TJ/g)) { for (const h of tj[1].matchAll(/<([0-9a-f]*)>/g)) out += Buffer.from(h[1], 'hex').toString('latin1'); out += '\n'; }
  }
  return out;
}

describe('the row on every surface', () => {
  const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', DEFAULT_UNITS: 'm' });
  let app: Awaited<ReturnType<typeof buildApp>>;
  before(async () => { app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } }); });
  after(() => app.close());

  // public sample files: the first has a loss that reads as a gain, the second one that was never read, each beside a reflectance that passes
  for (const [file, id, value] of [['example1-noyes-ofl280.sor', 'sor-1', 'gain'], ['example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor', 'eng-2', 'unread']] as const) it(`${file}, ${id}: not graded in the PDF, the CSV and on the page`, async () => {
    const up = await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: readFileSync(new URL(`./fixtures/sor/${file}`, import.meta.url)) });
    assert.equal(up.statusCode, 201, up.body);
    const url = `/v1/traces/${up.json().id}`;
    const grade = (await app.inject({ method: 'POST', url: `${url}/grade`, headers: auth, payload: {} })).json().grade;
    const checks = grade.events.find((e: { eventId: string }) => e.eventId === id).checks as C[];
    const loss = checks.find((x) => x.pass === null)!;
    assert.ok(checks.some((x) => x.pass === true) && !checks.some((x) => x.pass === false), 'one check passes, none fails');
    assert.ok(value === 'gain' ? loss.value! < 0 : loss.value === null, JSON.stringify(loss));

    const [head, ...rows] = (await app.inject({ method: 'GET', url: `${url}/events.csv`, headers: auth })).body.trim().split('\r\n').map((l) => l.replace(/"[^"]*"/g, (q) => q.replace(/,/g, ' ')).split(','));
    const row = rows.find((r) => r[head.indexOf('event_id')] === id)!;
    assert.equal(row[head.indexOf('result')], '');
    assert.match(row[head.indexOf('checks')], /loss .* not graded/);

    // (the row's own texts, between its id and the next row's: each check whole, on one line or two, and no PASS as its result)
    const pdf = pdfText((await app.inject({ method: 'GET', url: `${url}/report.pdf`, headers: auth })).rawPayload);
    const from = pdf.lastIndexOf(`\n${id}\n`) + 1, text = pdf.slice(from, from + pdf.slice(from + id.length).search(/\n(sor|eng)-\d+\n|\nVerdict\n/) + id.length);
    assert.match(text.replace(/\n/g, ' '), /loss -?[\d.]* ?-? ?dB, limit [\d.]+: not graded reflectance .*: PASS not graded$/, text);
    assert.doesNotMatch(text, /\.\.\./);

    const page = loadPage(app, KEY);
    await page.settle();
    page.byId('res-grade').click();
    await page.settle();
    const tr = page.byId('ev-body').children.find((x) => 'getAttribute' in x && x.getAttribute('data-id') === id) as FakeEl;
    assert.match(tr.textContent, /Not graded/);
    assert.match(String(tr.getAttribute('aria-label')), /, result not graded$/);
  });
});
