/**
 * With no detected launch cable a distance is one plain number: no "from the OTDR port" label and no repeat
 * "(the OTDR reads ...)". With a launch cable the distance past it is labeled and the OTDR's own reading is given.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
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
async function upload(a: App, bytes: Buffer): Promise<{ id: string; trace: { launch?: { detected: boolean; xM: number | null } } }> {
  const r = await a.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: bytes });
  assert.equal(r.statusCode, 201, r.body);
  return r.json();
}
const ask = async (a: App, id: string, expected?: number) => (await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: id, ...(expected ? { expected_length_m: expected } : {}) } })).json();

describe('one plain number when there is no launch cable', () => {
  it('example5 (no launch cable): break answer, verdict and next steps carry no basis label and no repeat', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor'));
      assert.notEqual(up.trace.launch?.detected, true);
      const r = await ask(a, up.id, 1500);
      assert.equal(r.outcome, 'break', r.answer);
      const all = [r.answer, r.headline, r.finding.headline, r.finding.explanation, r.grade?.summary, ...r.nextSteps, ...r.warnings].join('\n');
      assert.ok(!/OTDR port/.test(all), all);
      assert.ok(!/OTDR reads/.test(all), all);
      assert.ok(!/launch cable/.test(r.headline), r.headline);
      // the headline is the number once, with its tolerance
      assert.match(r.headline, /^Break: the light ends at [\d,.]+ (?:ft|m) \(\+\/- [\d,.]+ (?:ft|m)\), [\d,.]+ (?:ft|m) short of the expected length/);
      // (the Verdict carries the one-sided range a reflection's tail leaves, in the same plain numbers: round eleven, R1)
      assert.match(r.grade.summary, /^FAIL: the fiber ends at [\d,.]+ ft, short of the expected length \([\d,.]+ ft\): no continuity \(break\)\.(?: The break may be as near as [\d,.]+ ft\.)?(?: The fiber may run on as far as [\d,.]+ ft\.)?$/);
      // (round twelve: the range reaches where the samples first stand at the noise floor, 2,121 ft, less the +/-; the
      // reflection's tail reading had stopped at 2,015 ft with the trace still 4 dB over the floor. 2.4.1: that stretch falls
      // at 88 dB per km, which is the receiver recovering and no fiber, so the range ends with the tail again; where the
      // stretch is not shown steeper than fiber it still reaches the floor)
      assert.match(r.answer, /Verdict: FAIL: the fiber ends at 1,761 ft, short of the expected length \(4,921 ft\): no continuity \(break\)\. The fiber may run on as far as 2,015 ft\./);
      // (a plain +/-, or the one-sided range a reflection's tail leaves: round eleven, R1)
      assert.match(r.nextSteps[0], /^Look for (?:a break about [\d,.]+ ft, within \+\/- |the break at [\d,.]+ ft; if the fiber is whole there, on to [\d,.]+ ft\.$)/);
    } finally {
      await a.close();
    }
  });

  it('example2 (launch cable detected): the distance past it is labeled and the OTDR reading follows once', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example2-exfo-maxtester730c.sor'));
      assert.equal(up.trace.launch?.detected, true);
      const r = await ask(a, up.id, 5000);
      assert.match(r.headline, /past the end of the launch cable \(the OTDR reads [\d,.]+ ft(?: \([\d.]+ mi\))?, \+\/- [\d,.]+ ft\)/);
      assert.match(r.grade.summary, /past the end of the launch cable \(the OTDR reads [\d,.]+ ft(?: \([\d.]+ mi\))?\)/);
      assert.match(r.nextSteps[0], /past the end of the launch cable \(the OTDR reads [\d,.]+ ft(?: \([\d.]+ mi\))?\)/);
    } finally {
      await a.close();
    }
  });

  it('shot-quality text without a launch cable has no basis label', async () => {
    const a = await appWith();
    try {
      const up = await upload(a, fixture('example5-exfo-rtu2ftbx735c-sm7r-ea-hrd.sor'));
      const q = (await a.inject({ method: 'GET', url: `/v1/traces/${up.id}/quality?expected_length_m=1500`, headers: auth })).json();
      assert.ok(q.findings.length > 0);
      for (const f of q.findings) assert.ok(!/from the OTDR port/.test(f.message), `${f.code}: ${f.message}`);
    } finally {
      await a.close();
    }
  });
});
