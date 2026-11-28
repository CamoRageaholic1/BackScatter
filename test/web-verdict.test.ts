// One pass / fail for a trace on the page: the result bar, the Traces list badge and tally, the Grade settings hint and the
// cable rows all take it from the same function (grade + fault finding), so a fiber that breaks short of its expected
// length is never Pass in one place and Fail in another. The pure part of app.js is between the <verdict> markers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';

const js = readFileSync(join(process.cwd(), 'src/web/static/app.js'), 'utf8');
const src = /\/\/ <verdict>([\s\S]*?)\/\/ <\/verdict>/.exec(js)?.[1] ?? '';

type Finding = { trace_id: string; event_id: string; outcome: string };
type Entry = { id: string; pf: boolean | null; gp: boolean | null; brk: boolean };
type State = {
  traceId: string; grade: { trace_id: string; grade: { pass: boolean } } | null; finding: Finding | null;
  findingStale: boolean; gradeStale: boolean; gradeErr: string | null;
};
type V = { broke: boolean; pass: boolean | null };
type Api = { effectivePass: (g: boolean | null | undefined, broke: boolean) => boolean | null; openVerdict: () => V; syncOpenPf: () => void };

// The block runs against stand-ins for the page's state, as the page's own functions read it.
function rig(over: Partial<State> = {}, ent: Partial<Entry> = {}) {
  const state: State = { traceId: 't1', grade: null, finding: null, findingStale: false, gradeStale: false, gradeErr: null, ...over };
  const entry: Entry = { id: 't1', pf: null, gp: null, brk: false, ...ent };
  const calls = { renders: 0 };
  const make = new Function('state', 'gradeNow', 'findingEvent', 'sessionEntry', 'renderSession', `${src}\nreturn { effectivePass: effectivePass, openVerdict: openVerdict, syncOpenPf: syncOpenPf };`);
  const api = make(
    state,
    () => (state.grade && state.grade.trace_id === state.traceId ? state.grade : null),
    () => (state.finding && state.finding.trace_id === state.traceId ? { id: state.finding.event_id } : null),
    (id: string) => (id === entry.id ? entry : null),
    () => { calls.renders++; },
  ) as Api;
  return { state, entry, calls, api };
}
const grade = (pass: boolean) => ({ trace_id: 't1', grade: { pass } });
const finding = (outcome: string): Finding => ({ trace_id: 't1', event_id: 'e3', outcome });

describe('page: the one pass / fail decision', () => {
  it('has the verdict markers in app.js', () => assert.ok(src.includes('function effectivePass')));

  it('a break fails the trace whatever the grade says, even with no grade', () => {
    const { api } = rig();
    assert.equal(api.effectivePass(true, true), false);
    assert.equal(api.effectivePass(false, true), false);
    assert.equal(api.effectivePass(null, true), false);
    assert.equal(api.effectivePass(true, false), true);
    assert.equal(api.effectivePass(false, false), false);
    assert.equal(api.effectivePass(null, false), null);
    assert.equal(api.effectivePass(undefined, false), null);
  });

  it('the open trace: a passing grade plus a break is Fail (the case the bar and the list disagreed on)', () => {
    const { api } = rig({ grade: grade(true), finding: finding('break') });
    assert.deepEqual(api.openVerdict().pass, false);
    assert.equal(api.openVerdict().broke, true);
  });

  it('the open trace: no break, or another outcome, leaves the grade as it is', () => {
    assert.equal(rig({ grade: grade(true), finding: finding('reaches_expected') }).api.openVerdict().pass, true);
    assert.equal(rig({ grade: grade(false), finding: finding('reaches_expected') }).api.openVerdict().pass, false);
    assert.equal(rig({ grade: grade(true) }).api.openVerdict().pass, true);
    assert.equal(rig().api.openVerdict().pass, null);
  });

  it('stale cases follow the bar: a stale finding is not a break, a stale grade still counts, another trace\'s answers do not', () => {
    assert.equal(rig({ grade: grade(true), finding: finding('break'), findingStale: true }).api.openVerdict().pass, true);
    assert.equal(rig({ grade: grade(true), finding: finding('break'), gradeStale: true }).api.openVerdict().pass, false);
    assert.equal(rig({ grade: grade(true), gradeStale: true }).api.openVerdict().pass, true);
    const other = rig({ grade: { trace_id: 'other', grade: { pass: false } }, finding: { trace_id: 'other', event_id: 'e1', outcome: 'break' } });
    assert.equal(other.api.openVerdict().pass, null);
  });

  it('the list entry of the open trace takes the bar\'s verdict, and the tally reads that entry', () => {
    const r = rig({ grade: grade(true), finding: finding('break') }, { pf: true, gp: true });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, false, 'was Pass in the list while the bar said Fail');
    assert.equal(r.entry.gp, true, 'the raw grade is kept apart, for the cable rows and the re-grade after a reload');
    assert.equal(r.entry.brk, true);
    assert.equal(r.calls.renders, 1);
    r.api.syncOpenPf();
    assert.equal(r.calls.renders, 1, 'no redraw when nothing changed');
  });

  it('a break with no grade yet is Fail in the list too, as in the bar', () => {
    const r = rig({ finding: finding('break') });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, false);
  });

  it('when the finding goes stale the list follows the bar back to the grade', () => {
    const r = rig({ grade: grade(true), finding: finding('break') });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, false);
    r.state.findingStale = true;
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, true);
    assert.equal(r.entry.brk, false);
  });

  it('while the trace is loading the entry keeps its last result; a grading error clears it', () => {
    const r = rig({}, { pf: true, gp: true });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, true);
    r.state.gradeErr = 'could not grade';
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, null);
    assert.equal(r.entry.gp, true, 'the last raw grade stays');
  });
});

describe('page: every pass / fail on the page goes through it', () => {
  const fn = (name: string) => {
    const i = js.indexOf(`function ${name}(`);
    assert.ok(i >= 0, name);
    const j = js.indexOf('\n  function ', i + 10);
    return js.slice(i, j < 0 ? undefined : j);
  };

  it('the result bar, the Grade settings hint and the cable rows ask for it', () => {
    assert.match(fn('renderResult'), /openVerdict\(\)/);
    assert.match(fn('renderResult'), /syncOpenPf\(\)/);
    assert.doesNotMatch(fn('renderResult'), /gr\.pass && /, 'no private break override in the bar');
    assert.match(fn('renderGradeHint'), /openVerdict\(\)/);
    assert.match(fn('renderGradeHint'), /verdictLabel\(v\)/, 'the hint says what the bar says, Cannot tell and Not graded included');
    assert.match(fn('renderGrade'), /renderGradeHint\(\)/);
    assert.match(fn('renderResult'), /renderGradeHint\(\)/, 'a new finding redraws the hint too');
    assert.doesNotMatch(fn('renderGrade'), /g\.grade\.pass \? 'Pass'/);
    assert.match(fn('renderCable'), /effectivePass\(/);
    assert.doesNotMatch(fn('renderCable'), /ce\.pf = !!g\.pass/);
  });

  it('no list entry is written from the raw grade any more', () => {
    assert.doesNotMatch(js, /setTracePf/);
    assert.doesNotMatch(js, /\.pf = !!/);
    assert.match(fn('runGrade'), /state\.grade = r;/);
  });

  it('the list badge and the tally both read the entry\'s pf', () => {
    const s = fn('renderSession');
    assert.match(s, /x\.pf === true/);
    assert.match(s, /x\.pf === false/);
  });
});

// The premise and the reload question, against the real server with a simulated fiber that ends short.
describe('a fiber that ends short of its expected length', () => {
  const KEYS = 'verdict-key-0123456789abcdef';
  const hdr = { authorization: `Bearer ${KEYS}` };
  it('grades Pass on its own events, breaks against the expected length, and the length-blind Pass is not kept past a new length', async () => {
    const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: KEYS, LOG_LEVEL: 'silent', RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
    try {
      const link = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 2500 }, { t: 'end', refl: -14.7 }] };
      const bytes = simShot(link, { lambda: 1550, seed: 5 }).bytes;
      const up = (await a.inject({ method: 'POST', url: '/v1/traces?name=short.sor', headers: { ...hdr, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) })).json();
      const g = (await a.inject({ method: 'POST', url: `/v1/traces/${up.id}/grade`, headers: hdr, payload: {} })).json();
      assert.equal(g.grade.pass, true, 'the raw grade of the events passes');
      const ask = (await a.inject({ method: 'POST', url: '/v1/ask', headers: hdr, payload: { trace_id: up.id, expected_length_m: 9000, deterministic_only: true } })).json();
      assert.equal(ask.finding.outcome, 'break');
      const row = (await a.inject({ method: 'GET', url: '/v1/traces', headers: hdr })).json().traces[0];
      // The ask kept the length for the trace, so the Pass graded without one no longer stands: a reloaded page is told
      // neither the stale Pass nor a grade nobody asked for, and the length comes back with the row.
      assert.equal(row.graded, null, 'never the length-blind Pass');
      assert.equal(row.expected_length_m, 9000);
      const again = (await a.inject({ method: 'POST', url: `/v1/traces/${up.id}/grade`, headers: hdr, payload: {} })).json();
      assert.equal(again.grade.pass, false, 'graded again without a length: at the kept one, so the break fails');
      assert.deepEqual((await a.inject({ method: 'GET', url: '/v1/traces', headers: hdr })).json().traces[0].graded, { pass: false });
    } finally {
      await a.close();
    }
  });
});
