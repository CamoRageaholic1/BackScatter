/**
 * Final UX pass, server side: the PDF and CSV take the expected length (same finding and grade as /v1/ask),
 * and the CSV adds a past-the-launch-cable column at the end.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { KEY } from './service-doubles.js';

const auth = { authorization: `Bearer ${KEY}` };
const fixture = (n: string) => readFileSync(new URL(`./fixtures/sor/${n}`, import.meta.url));

async function appWith() {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEY, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
  return buildApp({ config, deps: defaultDeps(config), logger: false });
}
type App = Awaited<ReturnType<typeof appWith>>;
async function upload(a: App, bytes: Buffer): Promise<{ id: string; trace: { events: Array<{ id: string; xM: number; type: string }> } }> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: bytes });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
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

describe('report and CSV take the expected length', () => {
  it('example2 with 5000 m expected: the PDF verdict is the break (no continuity) and the CSV fails the end row', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example2-exfo-maxtester730c.sor'));
      const ask = (await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: up.id, expected_length_m: 5000 } })).json();
      assert.equal(ask.outcome, 'break');
      assert.equal(ask.grade.pass, false);

      // The ask kept the expected length for the trace, so the report without one in its query knows about the break too.
      const kept = pdfText((await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf`, headers: auth })).rawPayload);
      assert.match(kept, /no continuity/, 'the kept length reaches the report');
      // Cleared (an explicit null), the report cannot know about the break.
      await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: up.id, expected_length_m: null, deterministic_only: true } });
      const plain = pdfText((await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf`, headers: auth })).rawPayload);
      assert.ok(!/no continuity/.test(plain), 'without the expected length the report cannot know about the break');

      const r = await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf?expected_length_m=5000`, headers: auth });
      assert.equal(r.statusCode, 200);
      const text = pdfText(r.rawPayload);
      assert.match(text, /FAIL/);
      assert.match(text, /no continuity/);
      assert.match(text, /short of the expected length/);
      assert.match(text, /FAULT/, 'the end event is marked as the fault');

      const csv = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/events.csv?expected_length_m=5000`, headers: auth })).body.split('\r\n');
      const head = csv[0].split(',');
      const endRow = csv.find((l) => /,end,/.test(l));
      assert.ok(endRow, 'an end event row');
      assert.match(endRow, /length past launch/);
      // (then the past-the-launch column and the break's stretch, appended so the columns before keep their places)
      assert.match(endRow, /,fail,[^,]*,[^,]*,[^,]*$/, 'result fail, then the past-the-launch column and the range');
      assert.deepEqual(head.slice(-3), ['distance_past_launch_ft', 'range_from_ft', 'range_to_ft']);
      const plainCsv = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/events.csv`, headers: auth })).body;
      assert.ok(!/length past launch/.test(plainCsv));
    } finally {
      await a.close();
    }
  });

  it('a fiber that reaches the expected length keeps the ordinary verdict; a bad value is a 400', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example2-exfo-maxtester730c.sor'));
      const base = pdfText((await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf`, headers: auth })).rawPayload);
      const ok = pdfText((await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf?expected_length_m=1000`, headers: auth })).rawPayload);
      assert.ok(!/no continuity/.test(ok));
      assert.equal(/FAIL/.test(ok), /FAIL/.test(base));
      for (const bad of ['0', '999999', 'abc']) {
        const r = await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/report.pdf?expected_length_m=${bad}`, headers: auth });
        assert.equal(r.statusCode, 400, bad);
      }
    } finally {
      await a.close();
    }
  });

  it('the events CSV keeps its first columns and appends the past-the-launch-cable distance (empty without a launch cable)', async () => {
    const a = await appWith();
    try {
      const withLaunch = await upload(a, fixture('example2-exfo-maxtester730c.sor'));
      const rows = (await a.inject({ method: 'GET', url: `/v1/traces/${withLaunch.id}/events.csv?units=m`, headers: auth })).body.trim().split('\r\n').map((l) => l.split(','));
      assert.deepEqual(rows[0].slice(0, 10), ['file', 'cable_id', 'fiber_id', 'wavelength_nm', 'event_id', 'source', 'type', 'role', 'marked_by_hand', 'distance_m']);
      assert.deepEqual(rows[0].slice(-3), ['distance_past_launch_m', 'range_from_m', 'range_to_m']);
      const dCol = rows[0].indexOf('distance_m'), pCol = rows[0].indexOf('distance_past_launch_m');
      const launch = (await a.inject({ method: 'GET', url: `/v1/traces/${withLaunch.id}`, headers: auth })).json().trace.launch.xM as number;
      assert.ok(launch > 100);
      const row = rows[1];
      assert.ok(Math.abs(Number(row[dCol]) - Number(row[pCol]) - launch) < 0.02, 'distance minus launch');

      const none = await upload(a, fixture('example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor'));
      const r2 = (await a.inject({ method: 'GET', url: `/v1/traces/${none.id}/events.csv?units=m`, headers: auth })).body.trim().split('\r\n').map((l) => l.split(','));
      assert.deepEqual(r2[0].slice(-3), ['distance_past_launch_m', 'range_from_m', 'range_to_m']);
      const p2 = r2[0].indexOf('distance_past_launch_m');
      for (const r of r2.slice(1)) assert.equal(r[p2], '', 'no launch cable: nothing to subtract');
    } finally {
      await a.close();
    }
  });
});
