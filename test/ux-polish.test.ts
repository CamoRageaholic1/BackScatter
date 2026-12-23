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

  it('control edges are at least 3:1 against every surface, in both themes, and every control uses them (WCAG 1.4.11)', () => {
    const lum = (hex: string) => {
      const c = [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
    const block = (sel: RegExp) => sel.exec(pageCss)?.[1] ?? '';
    const tok = (css: string, name: string) => new RegExp(`--${name}: (#[0-9A-Fa-f]{6})`).exec(css)?.[1] ?? '';
    const themes = { light: block(/^:root \{([\s\S]*?)\n\}/m), dark: block(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/) };
    for (const [name, css] of Object.entries(themes)) {
      const edge = tok(css, 'control-line');
      assert.ok(edge, `${name} --control-line`);
      for (const bg of ['surface', 'surface-2', 'bg']) assert.ok(ratio(edge, tok(css, bg)) >= 3, `${name}: control edge on --${bg} is ${ratio(edge, tok(css, bg)).toFixed(2)}:1`);
    }
    for (const sel of ['.seg {', '.btn {', '.unit-input {', 'textarea, select, input[type="text"] {', '.key input {']) {
      const i = pageCss.indexOf('\n' + sel);
      assert.ok(i >= 0, sel);
      assert.match(pageCss.slice(i, pageCss.indexOf('}', i)), /border: 1px solid var\(--control-line\)/, sel);
    }
  });

  it('the chart scales to the fiber, not the noise floor past its end', () => {
    const m = /\/\/ <yrange>([\s\S]*?)\/\/ <\/yrange>/.exec(pageJs);
    assert.ok(m, 'yrange markers in app.js');
    const levelRange = new Function(`${m[1]}\nreturn levelRange;`)() as (mn: number[], mx: number[], i0: number, i1: number, end: number | null) => { lo: number; hi: number };
    // a fiber from -25 to -35 dB over bins 0..79, then noise around -55 dB to bin 99
    const mn = Array.from({ length: 100 }, (_, i) => (i < 80 ? -25 - i / 8 - 0.2 : -58));
    const mx = Array.from({ length: 100 }, (_, i) => (i < 80 ? -25 - i / 8 + 0.2 : -52));
    const r = levelRange(mn, mx, 0, 99, 79);
    assert.ok(r.hi > -25 && r.lo > -45 && r.lo < -35, JSON.stringify(r));
    assert.ok((r.hi - -35) / (r.hi - r.lo) > 0.5, 'the fiber takes more than half the height');
    assert.deepEqual(levelRange(mn, mx, 85, 99, 79), { lo: -58, hi: -52 }, 'a view past the end shows the noise as it is');
    assert.equal(levelRange(mn, mx, 0, 99, null).lo, -58, 'no end of the light: the whole range');
    assert.equal(levelRange(mn, mx, 0, 60, 79).lo, mn[60], 'a view inside the fiber: as it is');
  });

  it('chart colours mean one thing: the AI has its own, the span and the selection are not green or amber, the legend follows the finding', () => {
    assert.match(pageJs, /ai: tok\('--ai'\)/);
    assert.match(pageJs, /span: tok\('--span'\)/);
    assert.match(pageJs, /selected: tok\('--ink-2'\)/);
    assert.match(pageCss, /\.lg-fault\.calm \{ color: var\(--ink\); \}/);
    assert.match(fnSrc('renderLegend'), /isProblem\(state\.finding\)/);
    assert.match(pageJs, /function markGroups\(marks\)/, 'marks a few pixels apart share one label');
  });

  it('copy reads like a colleague wrote it: no flag names, one term per idea, no note about a feature that is off', () => {
    assert.match(fnSrc('renderEvents'), /text: flagWords\(e\.flags\)/, 'flags in words');
    assert.match(pageJs, /'confirmed-by-engine': 'engine agrees'/);
    assert.match(pageJs, /\$\('ask-note'\)\.hidden = s\.ai\.provider === 'off';/);
    assert.match(pageHtml, /id="ask-note" hidden>/, 'hidden until the status says the AI is on');
    assert.match(pageJs, /\['end', 'far end of the fiber'\]/, 'a person\'s label says the fiber ends here; the detected reading stays "End of the light"');
    assert.doesNotMatch(pageJs, /'deterministic' :|Deterministic answer|'Far end of the light'/);
    assert.match(fnSrc('renderSession'), /!\(noRetry && x\.file && noRetry\.get\(x\.file\)\)/, 'no Retry on a file the server refused for what it is');
    for (const [name, text] of [['app.js', pageJs], ['index.html', pageHtml], ['app.css', pageCss]]) assert.ok(!text.includes('—'), `no em dash in ${name}`);
  });

  it('small fixes: a tech note box tall enough with a placeholder that fits, unit suffixes centred, no right-aligned mono placeholder', () => {
    assert.match(pageHtml, /<textarea id="note" maxlength="4000" rows="4" placeholder="Ticket, strand, where you shot from"><\/textarea>/);
    assert.match(pageCss, /textarea \{ resize: vertical; min-height: 7\.5em;/);
    assert.match(pageCss, /\.unit-input \.unit-suffix \{ display: flex; align-items: center;/);
    assert.doesNotMatch(pageHtml, /placeholder="optional"/);
    assert.match(pageHtml, /<summary id="status-sum"><span class="st-k">Status: <\/span>/, 'the status button is named by its visible words (no aria-label that differs from them)');
  });

  it('the verdict word is small beside the headline: the distance is the largest type in the result area', () => {
    assert.match(pageCss, /\.ans-num \{ font: 500 clamp\(34px/);
    assert.match(pageCss, /\.verdict-word \{[^}]*font: 600 var\(--fs-3\)/);
  });
});

// A healthy fiber reads calmly: the server's low confidence there is about the fault pick (there is no fault to pick), not about
// the fiber. Real cautions on a healthy-looking trace keep their caution style.
describe('page: the healthy fiber reads calmly', () => {
  type F = { outcome: string; concern: unknown; confidence?: string };
  type Ask = { warnings: string[]; disagreement?: boolean; grade?: { pass: boolean } | null; fault?: { worst_quality_finding: { severity: string } | null } };
  const m = /\/\/ <calm>([\s\S]*?)\/\/ <\/calm>/.exec(pageJs);
  const C = new Function(`${m?.[1] ?? ''}\nreturn { isCalm, isNoFaultNote, calmSteps };`)() as { isCalm: (f: F, a: Ask) => boolean; isNoFaultNote: (w: string) => boolean; calmSteps: (s: string[]) => string[] };
  const noFault = 'The fiber reaches the far end and no event reaches 0.15 dB: no clear fault on this trace. Check the far-end equipment, the other wavelength, and the connectors at both ends.';
  const largest = 'The fiber reaches the far end and no event reaches 0.5 dB; this is the largest loss (0.31 dB). Low confidence: confirm from the other end or at another wavelength.';
  const healthy: F = { outcome: 'reaches_expected', concern: null };

  it('has the calm markers in app.js', () => assert.ok(m, 'calm markers'));

  it('reaches the expected length, nothing of concern, only no-clear-fault notes: calm', () => {
    assert.equal(C.isCalm(healthy, { warnings: [noFault] }), true);
    assert.equal(C.isCalm(healthy, { warnings: [largest] }), true);
    assert.equal(C.isCalm(healthy, { warnings: [] }), true);
  });

  it('a real caution, a concern, a break, a failed shot or an AI disagreement is never calm', () => {
    const cautions = [
      'Possible gainer at 175 ft (-0.16 dB) past the end of the launch cable: this one-way shot reads a gain there.',
      'No launch cable was detected. If the reflective event at 1,640 ft is the end of a launch cable, load the trace again with launch_m 500 so distances are measured past it; if there was no launch cable, ignore this.',
      'The 1.20 dB step at 13,000 ft past the end of the launch cable is at the expected far end (about 13,123 ft): taken as the far-end equipment (splitter or panel), not the fault.',
      'The fiber reaches the far end and no event in the fiber reaches 0.5 dB; the launch-end connector (the FDP port) reads 0.80 dB: clean and scope the FDP port and jumper first.',
      'The fiber reaches the far end and no event in the list reaches 0.15 dB, but the loss at 49,213 ft was not read, so this trace cannot say there is no fault.',
      'The fiber reaches the far end. The grade of this trace is FAIL: sor-2 at 5,027 ft, graded as a splice: 3.36 dB is over the 0.30 dB splice limit.',
      'The trace fades into the noise at 12,000 ft, short of the expected far end (about 13,123 ft): that is the end of the dynamic range, not necessarily a break.',
    ];
    for (const w of cautions) {
      assert.equal(C.isNoFaultNote(w), false, w.slice(0, 40));
      assert.equal(C.isCalm(healthy, { warnings: [noFault, w] }), false, w.slice(0, 40));
    }
    assert.equal(C.isCalm({ outcome: 'event_of_concern', concern: { check: 'event loss' } }, { warnings: [] }), false);
    assert.equal(C.isCalm({ outcome: 'reaches_expected', concern: { check: 'event loss' } }, { warnings: [] }), false);
    assert.equal(C.isCalm({ outcome: 'break', concern: null }, { warnings: [] }), false);
    assert.equal(C.isCalm({ outcome: 'end_of_fiber', concern: null }, { warnings: [noFault] }), false, 'no expected length: not checked, not calm');
    assert.equal(C.isCalm(healthy, { warnings: [], fault: { worst_quality_finding: { severity: 'fail' } } }), false);
    assert.equal(C.isCalm(healthy, { warnings: [], fault: { worst_quality_finding: { severity: 'warn' } } }), true);
    assert.equal(C.isCalm(healthy, { warnings: [], disagreement: true }), false);
    assert.equal(C.isCalm(healthy, { warnings: [], grade: { pass: false } }), false, 'the grade fails, with no warning');
    assert.equal(C.isCalm(healthy, { warnings: [], grade: { pass: true } }), true);
    assert.equal(C.isCalm(healthy, { warnings: [], grade: null }), true);
    assert.equal(C.isCalm({ ...healthy, confidence: 'low' }, { warnings: [noFault] }), true, 'a healthy fiber at low confidence is calm');
  });

  it('the advice to confirm stays, without "low confidence" on a healthy fiber', () => {
    assert.deepEqual(C.calmSteps(['No break found.', 'Low confidence: confirm from the other end or at another wavelength.']),
      ['No break found.', 'To be sure, shoot it from the other end or at another wavelength.']);
  });

  it('the result area and the card drop the confidence chip and the alarm box only when calm', () => {
    const a = fnSrc('renderAnswer');
    assert.match(a, /if \(calm\) fact\('Fault', 'none found on this trace'\);\s*else fact\('Confidence'/);
    assert.match(a, /if \(!calm\) warn\.appendChild\(h\('div', \{ class: 'callout', role: 'note' \}/, 'next to a caution, a plain note, not amber');
    assert.match(a, /h\('div', \{ class: 'callout warn', role: 'note' \}, h\('strong', \{ text: isGainerWarning\(w\)/, 'cautions keep the caution style');
    assert.match(fnSrc('renderAsk'), /if \(isCalm\(f, r\)\) fact\('Fault', 'none found on this trace'\);/);
  });

  it('against the real server: a simulated clean fiber that reaches its expected length is calm, the same fiber with no expected length is not', async () => {
    const a = await app();
    try {
      const t = (await up(a, KEY, simShot(link(3000), { lambda: 1550, seed: 1 }).bytes, 'clean.sor')).json();
      const ask = (exp?: number) => a.inject({ method: 'POST', url: '/v1/ask?units=ft', headers: bearer(KEY), payload: { trace_id: t.id, deterministic_only: true, expected_length_m: exp ?? null } }).then((r) => r.json());
      const r = await ask(4000);
      assert.equal(r.finding.outcome, 'reaches_expected', JSON.stringify(r.finding));
      // The case this is about was a healthy pick at low confidence; since the end-of-fiber rules of 2.4 the server reads this
      // one at medium. The calm rule does not read the confidence, so either is the case (low is pinned with the helpers above).
      assert.ok(['low', 'medium'].includes(r.finding.confidence), 'a healthy pick below high confidence: ' + r.finding.confidence);
      assert.ok(r.warnings.every(C.isNoFaultNote), JSON.stringify(r.warnings));
      assert.equal(C.isCalm(r.finding, r), true);
      // No expected length: null, since the server keeps the length the first ask gave.
      const none = await ask();
      assert.equal(C.isCalm(none.finding, none), false);
    } finally {
      await a.close();
    }
  });
});

describe('page: the brand colours, where they pass', () => {
  const lum = (hex: string) => {
    const c = [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const tok = (css: string, name: string) => new RegExp(`--${name}: (#[0-9A-Fa-f]{6})`).exec(css)?.[1] ?? '';
  const light = /^:root \{([\s\S]*?)\n\}/m.exec(pageCss)?.[1] ?? '';
  const dark = /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/.exec(pageCss)?.[1] ?? '';

  it('Warm White ground, Charcoal ink, Pulse Orange as the fill of the primary action and the cursors', () => {
    assert.equal(tok(light, 'bg'), '#F5F2EE');
    assert.equal(tok(light, 'ink'), '#202124');
    assert.equal(tok(dark, 'surface'), '#202124');
    for (const css of [light, dark]) { assert.equal(tok(css, 'accent-fill'), '#FF5A00'); assert.equal(tok(css, 'cursor'), '#FF5A00'); }
    assert.match(pageCss, /\.btn-primary \{ background: var\(--accent-fill\);/);
  });

  it('orange is never small text below 4.5:1: the text accent and the label on an orange fill pass in both themes', () => {
    for (const [name, css] of [['light', light], ['dark', dark]]) {
      for (const bg of ['bg', 'surface', 'surface-2', 'accent-weak']) assert.ok(ratio(tok(css, 'accent'), tok(css, bg)) >= 4.5, `${name}: --accent on --${bg} ${ratio(tok(css, 'accent'), tok(css, bg)).toFixed(2)}`);
      assert.ok(ratio(tok(css, 'accent-ink'), tok(css, 'accent-fill')) >= 4.5, `${name}: label on the orange fill`);
      assert.ok(ratio(tok(css, 'cursor-ink'), tok(css, 'cursor')) >= 4.5, `${name}: cursor letter`);
      for (const bg of ['bg', 'surface', 'surface-2']) assert.ok(ratio(tok(css, 'ink-3'), tok(css, bg)) >= 4.5, `${name}: --ink-3 on --${bg}`);
    }
    assert.ok(ratio('#FF5A00', '#FFFFFF') < 4.5, 'which is why the brand orange is not the light text accent');
  });

  // In light the text accent is a deep orange and the fault red is dark too, so hue is what tells them apart. In dark the accent
  // is the saturated brand orange and the fault red a light salmon: they differ in lightness, and moving the red toward pink
  // would run into the hand-added events' magenta, so dark keeps its red.
  it('in light, an orange link never looks like the fault red: their hues sit at least 40 degrees apart', () => {
    const hue = (hex: string) => {
      const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(1 + i, 3 + i), 16) / 255);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return (h * 60 + 360) % 360;
    };
    const gap = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
    assert.ok(gap(hue(tok(light, 'accent')), hue(tok(light, 'bad'))) >= 40, `accent ${tok(light, 'accent')} vs bad ${tok(light, 'bad')}`);
    for (const [name, css] of [['light', light], ['dark', dark]]) {
      for (const bg of ['bg', 'surface', 'bad-bg']) assert.ok(ratio(tok(css, 'bad'), tok(css, bg)) >= 4.5, `${name}: --bad on --${bg}`);
    }
  });
});
