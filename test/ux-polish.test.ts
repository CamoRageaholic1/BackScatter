// The server side of the page polish: the caller's own trace list, Retry-After on every 429 and 503, and the
// bidirectional compare guard for traces that are not the same fiber. Simulated plant only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { reverseLink, simShot } from '../src/multi/sim.js';
import { ServiceError } from '../src/tools/service.js';
import { defaultDeps } from '../src/tools/deps.js';

const KEY = 'polish-key-0123456789abcdef';
const KEY2 = 'polish-key2-0123456789abcdef';
const RO = 'polish-readonly-0123456789abcdef';
const bearer = (k: string) => ({ authorization: `Bearer ${k}` });

const link = (len: number) => ({ elements: [
  { t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 },
  { t: 'fiber', len }, { t: 'splice', loss: 0.1 },
  { t: 'fiber', len: 1000 }, { t: 'end', refl: -14.7 },
] });

async function app(extra: Record<string, string> = {}, depsPatch: Record<string, unknown> = {}) {
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: `${KEY},${KEY2},${RO}:read`, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000', ...extra });
  return buildApp({ config, deps: { ...defaultDeps(config), ...depsPatch }, logger: false });
}
type App = Awaited<ReturnType<typeof app>>;
const up = (a: App, key: string, bytes: Uint8Array, name = 'shot.sor') =>
  a.inject({ method: 'POST', url: `/v1/traces?name=${name}`, headers: { ...bearer(key), 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) });

describe('GET /v1/traces (the caller\'s own list)', () => {
  it('lists only the caller\'s traces, oldest first, with the fields the page needs', async () => {
    const a = await app();
    try {
      const one = (await up(a, KEY, simShot(link(3000), { lambda: 1550, seed: 1 }).bytes, 'a.sor')).json();
      const two = (await up(a, KEY, simShot(link(3000), { lambda: 1310, seed: 2 }, { fiberId: '2' }).bytes, 'b.sor')).json();
      const theirs = (await up(a, KEY2, simShot(link(2000), { lambda: 1550, seed: 3 }).bytes, 'theirs.sor')).json();
      const r = await a.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) });
      assert.equal(r.statusCode, 200, r.body);
      const j = r.json();
      assert.equal(j.count, 2);
      assert.deepEqual(j.traces.map((t: { id: string }) => t.id), [one.id, two.id]);
      assert.ok(!j.traces.some((t: { id: string }) => t.id === theirs.id), 'never another key\'s trace');
      const t = j.traces[0];
      assert.equal(t.file_name, 'a.sor');
      assert.equal(t.wavelength_nm, 1550);
      assert.equal(t.cable_id, 'NF-TEST');
      assert.equal(j.traces[1].fiber_id, '2');
      assert.ok(t.length_m > 3000 && t.length_m < 6000, String(t.length_m));
      assert.equal(t.graded, null);
      assert.ok(Date.parse(t.expires_at) > Date.now());
      assert.ok(!('trace' in t) && !('bytes' in t), 'a summary, not the trace');
      const other = (await a.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY2) })).json();
      assert.deepEqual(other.traces.map((x: { id: string }) => x.id), [theirs.id]);
    } finally {
      await a.close();
    }
  });

  it('needs a key, works with the read scope, and remembers the last pass / fail until a label changes it', async () => {
    const a = await app();
    try {
      assert.equal((await a.inject({ method: 'GET', url: '/v1/traces' })).statusCode, 401);
      const none = await a.inject({ method: 'GET', url: '/v1/traces', headers: bearer(RO) });
      assert.equal(none.statusCode, 200);
      assert.deepEqual(none.json(), { traces: [], count: 0 });
      const t = (await up(a, KEY, simShot(link(3000), { lambda: 1550, seed: 1 }).bytes)).json();
      const g = (await a.inject({ method: 'POST', url: `/v1/traces/${t.id}/grade`, headers: bearer(KEY), payload: {} })).json();
      const listed = () => a.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) }).then((r) => r.json().traces[0]);
      assert.deepEqual((await listed()).graded, { pass: !!g.grade.pass });
      const ev = t.trace.events.find((e: { type: string }) => e.type !== 'front');
      await a.inject({ method: 'POST', url: `/v1/traces/${t.id}/labels`, headers: bearer(KEY), payload: { event_id: ev.id, role: 'ghost' } });
      assert.equal((await listed()).graded, null, 'a label makes the old answer stale');
      await a.inject({ method: 'DELETE', url: `/v1/traces/${t.id}`, headers: bearer(KEY) });
      assert.equal((await a.inject({ method: 'GET', url: '/v1/traces', headers: bearer(KEY) })).json().count, 0);
    } finally {
      await a.close();
    }
  });
});

describe('Retry-After on every 429 and 503', () => {
  const sor = simShot(link(3000), { lambda: 1550, seed: 1 }).bytes;
  for (const [status, code] of [[429, 'too_many_analyses'], [503, 'analyzer_busy'], [503, 'shutting_down']] as const) {
    it(`${status} ${code}`, async () => {
      const a = await app({}, { analyzeAsync: async () => { throw new ServiceError(status, code, 'x'); } });
      try {
        const r = await up(a, KEY, sor);
        assert.equal(r.statusCode, status);
        assert.equal(r.json().error.code, code);
        assert.ok(Number(r.headers['retry-after']) >= 1, String(r.headers['retry-after']));
      } finally {
        await a.close();
      }
    });
  }
  it('the rate limit and failed-sign-in limit already do', async () => {
    const a = await app({ RATE_LIMIT_BURST: '6', RATE_LIMIT_PER_MIN: '1' });
    try {
      for (let i = 0; i < 6; i++) await a.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) });
      const r = await a.inject({ method: 'GET', url: '/v1/status', headers: bearer(KEY) });
      assert.equal(r.statusCode, 429);
      assert.ok(Number(r.headers['retry-after']) >= 1);
    } finally {
      await a.close();
    }
  });
});

describe('compare "the other end" on traces that are not the same fiber', () => {
  it('answers 422 with the length difference, and still compares the real other end', async () => {
    const a = await app();
    try {
      const ab = (await up(a, KEY, simShot(link(3000), { lambda: 1550, seed: 1 }).bytes, 'ab.sor')).json();
      const ba = (await up(a, KEY, simShot(reverseLink(link(3000)), { lambda: 1550, seed: 2 }).bytes, 'ba.sor')).json();
      const longer = (await up(a, KEY, simShot(link(9000), { lambda: 1550, seed: 3 }).bytes, 'long.sor')).json();
      const cmp = (b: string, units = 'm') => a.inject({ method: 'POST', url: `/v1/compare?units=${units}`, headers: bearer(KEY), payload: { kind: 'bidirectional', a: ab.id, b } });
      const bad = await cmp(longer.id);
      assert.equal(bad.statusCode, 422, bad.body);
      assert.equal(bad.json().error.code, 'not_same_fiber');
      assert.match(bad.json().error.message, /launch cable/);
      assert.match(bad.json().error.message, /^These traces are not the same fiber: their lengths differ by [\d,.]+ (m|km)\./);
      assert.match((await cmp(longer.id, 'ft')).json().error.message, /differ by [\d,]+ ft \([\d.]+ mi\)/);
      const good = await cmp(ba.id);
      assert.equal(good.statusCode, 200, good.body);
      assert.equal(good.json().result.length.agree, true);
    } finally {
      await a.close();
    }
  });
});

describe('POST /v1/ask with deterministic_only', () => {
  it('returns the deterministic answer in the asked unit with no model call, and is not counted as an ask', async () => {
    const a = await app({ ASK_MAX_PER_KEY: '1' });
    try {
      const t = (await up(a, KEY, simShot(link(3000), { lambda: 1550, seed: 1 }).bytes)).json();
      const post = (units: string) => a.inject({ method: 'POST', url: `/v1/ask?units=${units}`, headers: bearer(KEY), payload: { trace_id: t.id, deterministic_only: true } });
      const ft = await post('ft');
      assert.equal(ft.statusCode, 200, ft.body);
      assert.equal(ft.json().deterministic, true);
      assert.match(ft.json().answer, /\d ft/);
      const m = await post('m');
      assert.match(m.json().answer, /[\d,.]+ (m|km)\b/);
      assert.deepEqual(ft.json().finding.event_id, m.json().finding.event_id);
      assert.equal((await a.inject({ method: 'POST', url: '/v1/ask', headers: bearer(KEY), payload: { trace_id: t.id, deterministic_only: 'yes' } })).statusCode, 400);
    } finally {
      await a.close();
    }
  });
});

// The page itself (src/web/static): read as text, the way the browser gets it. Simulated plant only.
const pageJs = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
const pageHtml = readFileSync(join(process.cwd(), 'src/web/static/index.html'), 'utf8');
const pageCss = readFileSync(join(process.cwd(), 'src/web/static/app.css'), 'utf8');
const fnSrc = (name: string): string => {
  const i = pageJs.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  const j = pageJs.indexOf('\n  function ', i + 10);
  return pageJs.slice(i, j < 0 ? undefined : j);
};

describe('page: the answer comes first', () => {
  it('the result area holds the outcome, the distance with its frame, the confidence, the first next step and the warnings', () => {
    const result = /<section class="verdict" id="result"[\s\S]*?<\/section>/.exec(pageHtml)?.[0] ?? '';
    for (const id of ['result-h', 'res-word', 'res-dist', 'res-frame', 'res-facts', 'res-step', 'res-warn']) assert.match(result, new RegExp(`id="${id}"`), id);
    // in the order the eye reads it on a phone, so the focus order matches too
    const at = (id: string) => result.indexOf(`id="${id}"`);
    assert.ok(at('result-h') < at('res-dist') && at('res-dist') < at('res-step') && at('res-step') < at('res-warn'));
    const a = fnSrc('renderAnswer');
    assert.match(a, /D\(f\.past_launch_m\)/, 'the distance through the page formatter');
    assert.match(a, /basisWord\(f\)/, 'its frame named');
    assert.match(a, /CONF_BADGE\[f\.confidence\]/);
    assert.match(a, /askText\(first\)/, 'the server\'s deterministic next step');
    assert.doesNotMatch(a, /modelNote/, 'never the model\'s words');
  });

  it('the focus order is the visual order at every width: no CSS order, the document order is the reading order', () => {
    assert.doesNotMatch(pageCss, /(^|[;{\s])order:/m, 'no CSS order anywhere');
    assert.doesNotMatch(pageCss, /display: contents/);
    const at = (s: string) => { const i = pageHtml.indexOf(s); assert.ok(i >= 0, s); return i; };
    const seq = ['id="result"', 'id="cable-card"', 'class="panel scope"', '<aside class="side"', 'class="panel traces"', 'id="tools"', 'class="panel events"', 'id="downloads"'].map(at);
    assert.deepEqual(seq, [...seq].sort((a, b) => a - b), 'result, cable, trace, then the aside, then events and export');
    assert.match(pageCss, /\.workspace > \.side \{ grid-column: 2; grid-row: 1 \/ -1;/);
  });

  it('on a phone the header is one row: units and theme behind a Settings disclosure, the status as one word', () => {
    assert.match(pageHtml, /<button type="button" class="btn prefs-btn" id="prefs-btn" aria-expanded="false" aria-controls="prefs">Settings/);
    assert.match(pageHtml, /<div class="prefs" id="prefs" role="group" aria-label="Units and theme">/);
    assert.ok(pageHtml.indexOf('id="prefs-btn"') < pageHtml.indexOf('id="prefs"') && pageHtml.indexOf('id="prefs"') < pageHtml.indexOf('id="status"'));
    assert.match(fnSrc('setPrefs'), /aria-expanded/);
    assert.match(pageCss, /\.screen \{ height: clamp\(280px, 42vh, 360px\); \}/, 'a phone chart tall enough to read');
  });

  it('the verdict word is small beside the headline: the distance is the largest type in the result area', () => {
    assert.match(pageCss, /\.ans-num \{ font: 500 clamp\(34px/);
    assert.match(pageCss, /\.verdict-word \{[^}]*font: 600 var\(--fs-3\)/);
  });
});
