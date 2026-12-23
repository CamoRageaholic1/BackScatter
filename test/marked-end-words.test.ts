/**
 * An end the OTDR's table marks and this trace does not show is never said as seen: 2.4.0 said "the light ends here, plus or
 * minus 3.6 ft" over a warning that no light is seen past a place 8 miles before it. Words only; an end the samples do show
 * keeps its headline. Simulated records only.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { buildApp } from '../src/http/app.js';
import { writeSor } from '../src/sor/write.js';
import { defaultDeps } from '../src/tools/deps.js';
import { loadPage } from './page-dom.js';
import { KEY, testConfig } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', DEFAULT_UNITS: 'm' });

/** 1 us, 5 m, 1550 nm: fiber that fades into the noise near 36 km (or an open end at endM), and the OTDR's end marker at markM. */
function shot(markM: number, endM = Infinity): Uint8Array {
  let s = 9;
  const r = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const y = Array.from({ length: 14000 }, (_, i) => {
    const x = i * 5, port = -4 - 0.1 * Math.max(0, x - 100), fiber = x < endM ? -20 - 0.0002 * x : -14 - 0.3 * Math.max(0, x - endM - 100);
    return 5 * Math.log10(Math.abs(10 ** (Math.max(port, fiber) / 5) + 10 ** (-28 / 5) * g()) + 1e-12);
  });
  return writeSor({ wavelengthNm: 1550, pulseNs: 1000, groupIndex: 1.4682, backscatterCoefDb: -81.9, spacingM: 5, samplesDb: y, averagingTimeS: 30,
    events: [{ distanceM: markM, spliceLossDb: 0, reflectanceDb: null, slopeDbPerKm: 0.2, isEnd: true, kind: 'nonreflective' }] as any });
}

describe('an end the OTDR marks and the trace does not show', () => {
  let app: Awaited<ReturnType<typeof buildApp>>, unseen = '', seen = '';
  const post = async (url: string, payload: object) => { const r = await app.inject({ method: 'POST', url, headers: auth, payload }); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r; };
  const up = async (b: Uint8Array) => (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(b) })).json().id as string;
  const ask = async (id: string, more: object = {}) => (await post('/v1/ask', { trace_id: id, deterministic_only: true, ...more })).json();
  const tool = async (name: string, args: object) => (await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).body;
  before(async () => {
    app = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } });
    seen = await up(shot(20000, 20000));
    unseen = await up(shot(60000));
  });
  after(() => app.close());

  const SEEN_AS = /(light|fiber) (seems to )?ends? at 60[.,]000|light at 60[.,]000|60[.,]000 (km|m)[^.]{0,30}\+\/-/i;
  it('/v1/ask and MCP: the marker and how far light is shown, no plus or minus, the outcome as before', async () => {
    const a = await ask(unseen), f = a.finding;
    assert.deepEqual([a.outcome, f.confidence, f.reaches_expected], ['end_of_fiber', 'low', null]);
    assert.match(f.headline, /^The OTDR marks the end at 60\.000 km, event sor-1, but this trace shows light only to 3\d\.\d+ km\. This is not proof of a break/);
    assert.ok(f.light_seen_to_past_launch_m > 28000 && f.light_seen_to_past_launch_m < 36000);
    assert.match(a.nextSteps[0], /the OTDR marks the end at 60\.000 km, and this trace shows light only to 3\d/);
    const said = [f.headline, f.explanation, ...a.nextSteps, await tool('find_fault', { trace_id: unseen }), await tool('analyze_trace', { trace_id: unseen })].join(' ');
    assert.doesNotMatch(said, SEEN_AS);
    assert.doesNotMatch(said, /end or break at 60/i);
  });
  it('with an expected length the place named is where the light stops, as before', async () => {
    const f = (await ask(unseen, { expected_length_m: 60000 })).finding;
    assert.match(f.headline, /^The far end is not confirmed: this trace shows no light past 3\d/);
  });
  it('an end the trace shows keeps its headline', async () => {
    const f = (await ask(seen)).finding;
    assert.match(f.headline, /^Far end of the light at 20\.0\d\d km \(\+\/- /);
    assert.equal(f.light_seen_to_past_launch_m, undefined);
  });
  it('the page: the headline, the place and the button', async () => {
    const own = await buildApp({ config, deps: defaultDeps(config), logger: false, auditStream: { write: () => undefined } });
    await own.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(shot(60000)) });
    const page = loadPage(own, KEY);
    await page.settle();
    const row = page.byId('res-find');
    if (!row.hidden) { row.click(); await page.settle(); }
    const top = page.byId('result').textContent;
    assert.match(page.byId('result-h').textContent, /^The OTDR marks the end here, but this trace shows light only to /);
    assert.doesNotMatch(top, /The light ends here|Plus or minus/);
    assert.match(page.byId('res-sub').textContent, /^Where the OTDR put its end marker, not where this trace shows the light ending\./);
    assert.equal(page.byId('zfault').disabled, false);
    await own.close();
  });
  it('the cable list and its files say which length is only the marker', async () => {
    const body = { trace_ids: [unseen, seen], expected_length_m: 60000 }, r = (await post('/v1/cable', body)).json();
    const row = r.summary.rows[0];
    assert.equal(row.status, 'unknown');
    assert.ok(row.lightToM > 28000 && row.lightToM < 36000, JSON.stringify(row));
    assert.equal(r.summary.rows[1].lightToM, undefined);
    assert.match(r.grades[unseen].reasons[0], /^The OTDR marks the end at 60\.000 km, but this trace shows light only to 3\d/);
    assert.match((await post('/v1/cable/report.csv', body)).body, /The OTDR marks the end at 60/);
    assert.equal((await post('/v1/cable/report.pdf', body)).statusCode, 200);
  });
  it('the grade: the OTDR marks the end well past the end this trace shows, and no length was given: NOT GRADED, and it says both', async () => {
    const grade = async (id: string, body: object = {}) => (await post(`/v1/traces/${id}/grade`, body)).json().grade;
    const within = await grade(await up(shot(20300, 20000))), past = await up(shot(26000, 20000)), g = await grade(past);
    assert.equal(within.pass, true, within.summary);
    assert.deepEqual([g.pass, g.notGraded, g.continuity, g.summary], [false, true, 'cannot_tell', 'NOT GRADED: the trace does not show where the fiber ends.']);
    assert.match(g.reasons[0], /^The OTDR marks the end at 26[.,]000 k?m, but this trace shows light only to (20\.0|19\.9)\d+ km: .*Enter the expected length\.$/);
    assert.equal((await grade(past, { expected_length_m: 20000 })).pass, true);
    assert.match((await grade(past, { expected_length_m: 26000 })).summary, /^FAIL/);
    // (a person says where it ends)
    const named = await up(shot(26100, 20000));
    await post(`/v1/traces/${named}/labels`, { event_id: (await ask(named)).finding.event_id, role: 'end' });
    const byHand = await grade(named);
    assert.equal(byHand.pass, true, byHand.summary);
  });
  it('the command line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marked-end-'));
    try {
      writeFileSync(join(dir, 'm.sor'), shot(60000));
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'ask', join(dir, 'm.sor'), '', '--units', 'm'], { encoding: 'utf8', env: { PATH: process.env.PATH, AI_PROVIDER: 'off', AUTH_MODE: 'local' } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^ {2}finding .*marked by the OTDR; the trace shows light only to 3\d/m);
      assert.doesNotMatch(r.stdout, SEEN_AS);
    } finally { rmSync(dir, { recursive: true }); }
  });
});
