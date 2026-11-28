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

type Finding = { trace_id: string; event_id: string; outcome: string; reaches_expected?: boolean | null; continuity?: string };
type Entry = { id: string; pf: boolean | null; gp: boolean | null; brk: boolean; lc?: boolean; stale?: boolean; ng?: boolean; ct?: boolean };
type Grade = { trace_id: string; grade: { pass: boolean; notGraded?: boolean; continuity?: string }; span?: { end: { cable: boolean } } };
type State = {
  traceId: string; grade: Grade | null; finding: Finding | null;
  findingStale: boolean; gradeStale: boolean; gradeErr: string | null;
};
type V = { broke: boolean; pass: boolean | null; lenChecked: boolean; stale: boolean; notGraded: boolean; cannotTell: boolean };
type Label = { word: string; tone: 'ok' | 'bad' | 'stale' | 'neutral' };
type Api = {
  effectivePass: (g: boolean | null | undefined, broke: boolean, notGraded?: boolean, cannotTell?: boolean) => boolean | null; openVerdict: () => V; syncOpenPf: () => void;
  verdictLabel: (v: Partial<V>) => Label; entryLabel: (x: Partial<Entry>) => Label;
};

// The block runs against stand-ins for the page's state, as the page's own functions read it.
function rig(over: Partial<State> = {}, ent: Partial<Entry> = {}) {
  const state: State = { traceId: 't1', grade: null, finding: null, findingStale: false, gradeStale: false, gradeErr: null, ...over };
  const entry: Entry = { id: 't1', pf: null, gp: null, brk: false, ...ent };
  const calls = { renders: 0 };
  const make = new Function('state', 'gradeNow', 'findingEvent', 'sessionEntry', 'renderSession', `${src}\nreturn { effectivePass: effectivePass, openVerdict: openVerdict, syncOpenPf: syncOpenPf, verdictLabel: verdictLabel, entryLabel: entryLabel };`);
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
const finding = (outcome: string, reaches: boolean | null = outcome === 'break' ? false : null): Finding => ({ trace_id: 't1', event_id: 'e3', outcome, reaches_expected: reaches });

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

  it('when the finding goes stale the list follows the bar: no break any more, and shown as out of date', () => {
    const r = rig({ grade: grade(true), finding: finding('break') });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, false);
    r.state.findingStale = true;
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, true);
    assert.equal(r.entry.brk, false);
    assert.equal(r.entry.stale, true);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Out of date', tone: 'stale' });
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

describe('page: a verdict the page can stand behind', () => {
  const { api } = rig();
  it('green Pass only when the length was checked; otherwise a neutral pass that says so', () => {
    assert.deepEqual(api.verdictLabel({ pass: true, broke: false, lenChecked: true, stale: false }), { word: 'Pass', tone: 'ok' });
    assert.deepEqual(api.verdictLabel({ pass: true, broke: false, lenChecked: false, stale: false }), { word: 'Pass, length not checked', tone: 'neutral' });
    assert.deepEqual(api.verdictLabel({ pass: false, broke: false, lenChecked: false, stale: false }), { word: 'Fail', tone: 'bad' });
    assert.deepEqual(api.verdictLabel({ pass: null, broke: false, lenChecked: false, stale: false }), { word: 'Not graded', tone: 'neutral' });
  });

  it('out of date says so instead of a verdict, except a current break, which fails whatever the grade', () => {
    assert.deepEqual(api.verdictLabel({ pass: true, broke: false, lenChecked: true, stale: true }), { word: 'Out of date', tone: 'stale' });
    assert.deepEqual(api.verdictLabel({ pass: false, broke: false, lenChecked: true, stale: true }), { word: 'Out of date', tone: 'stale' });
    assert.deepEqual(api.verdictLabel({ pass: false, broke: true, lenChecked: true, stale: true }), { word: 'Fail', tone: 'bad' });
  });

  it('the length counts as checked by a current finding asked with an expected length, or a span that ends at a receive cable', () => {
    assert.equal(rig({ grade: grade(true), finding: finding('end_of_fiber', null) }).api.openVerdict().lenChecked, false, 'no expected length');
    assert.equal(rig({ grade: grade(true), finding: finding('reaches_expected', true) }).api.openVerdict().lenChecked, true);
    assert.equal(rig({ grade: grade(true), finding: finding('reaches_expected', true), findingStale: true }).api.openVerdict().lenChecked, false, 'not while out of date');
    assert.equal(rig({ grade: grade(true) }).api.openVerdict().lenChecked, false, 'no finding');
    assert.equal(rig({ grade: { ...grade(true), span: { end: { cable: true } } } }).api.openVerdict().lenChecked, true, 'receive cable');
    assert.equal(rig({ grade: { ...grade(true), span: { end: { cable: false } } } }).api.openVerdict().lenChecked, false);
  });

  it('the plowed-under case: a break with no expected length grades Pass, and the bar does not show it green', () => {
    const r = rig({ grade: grade(true), finding: finding('end_of_fiber', null) });
    const v = r.api.openVerdict();
    assert.equal(v.pass, true, 'effectivePass still decides pass');
    assert.deepEqual(r.api.verdictLabel(v), { word: 'Pass, length not checked', tone: 'neutral' });
  });

  it('stale follows a grade or a finding out of date', () => {
    assert.equal(rig({ grade: grade(true), gradeStale: true }).api.openVerdict().stale, true);
    assert.equal(rig({ finding: finding('reaches_expected', true), findingStale: true }).api.openVerdict().stale, true);
    assert.equal(rig({ grade: grade(true), finding: finding('reaches_expected', true) }).api.openVerdict().stale, false);
  });

  it('the list entry carries the length check and the out-of-date mark, and reads with the same words', () => {
    const r = rig({ grade: grade(true), finding: finding('end_of_fiber', null) });
    r.api.syncOpenPf();
    assert.equal(r.entry.lc, false);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Pass, length not checked', tone: 'neutral' });
    r.state.finding = finding('reaches_expected', true);
    r.api.syncOpenPf();
    assert.equal(r.entry.lc, true);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Pass', tone: 'ok' });
    r.state.gradeStale = true;
    r.api.syncOpenPf();
    assert.equal(r.entry.stale, true);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Out of date', tone: 'stale' });
    assert.deepEqual(r.api.entryLabel({ pf: true }), { word: 'Pass, length not checked', tone: 'neutral' }, 'a trace listed after a reload: the server does not keep the expected length');
  });
});

// A grade with no graded check at all (a plain fiber shot at 1490 or 1650 nm) comes back as notGraded: true with pass: false.
// The field is new on the server; a stubbed grade stands in for it here, and a missing field means false.
describe('page: a grade with no graded check is Not graded, never Pass or Fail', () => {
  const ngGrade = (): Grade => ({ trace_id: 't1', grade: { pass: false, notGraded: true } });

  it('effectivePass: not graded is null, a break still fails above it, a missing field changes nothing', () => {
    const { api } = rig();
    assert.equal(api.effectivePass(false, false, true), null);
    assert.equal(api.effectivePass(true, false, true), null);
    assert.equal(api.effectivePass(false, true, true), false, 'a break fails the trace whatever the grade');
    assert.equal(api.effectivePass(false, false, false), false);
    assert.equal(api.effectivePass(false, false), false, 'no field: as before');
  });

  it('the open trace and its label: neutral Not graded, not the pass: false the grade carries', () => {
    const r = rig({ grade: ngGrade() });
    const v = r.api.openVerdict();
    assert.equal(v.pass, null);
    assert.equal(v.notGraded, true);
    assert.deepEqual(r.api.verdictLabel(v), { word: 'Not graded', tone: 'neutral' });
    assert.equal(rig({ grade: grade(false) }).api.openVerdict().notGraded, false, 'missing field is false');
    const broke = rig({ grade: ngGrade(), finding: finding('break') }).api;
    assert.equal(broke.openVerdict().pass, false);
    assert.deepEqual(broke.verdictLabel(broke.openVerdict()), { word: 'Fail', tone: 'bad' });
  });

  it('the list entry and the tally follow: Not graded, even when it was Pass before', () => {
    const r = rig({ grade: ngGrade() }, { pf: true, gp: true });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, null, 'not left at its last result');
    assert.equal(r.entry.ng, true);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Not graded', tone: 'neutral' });
    assert.deepEqual(r.api.entryLabel({ pf: false, ng: true }), { word: 'Not graded', tone: 'neutral' }, 'never Fail');
  });

  it('every place reads the mark: the reloaded list, the cable rows, the grade panel, the result area', () => {
    const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); const j = js.indexOf('\n  function ', i + 10); return js.slice(i, j < 0 ? undefined : j); };
    assert.match(fn('traceRowEntry'), /pf: t\.graded && !isNotGraded\(t\.graded\)/);
    assert.match(fn('renderCable'), /effectivePass\(!!g\.pass, ce && ce\.brk, isNotGraded\(g\)/);
    assert.match(fn('renderGrade'), /isNotGraded\(gr\)/);
    assert.match(fn('renderResult'), /notGradedWhy\(gr\)/);
  });
});

// A trace that cannot separate a break from a healthy far end (it fades into the noise before an angled far end, or past a
// splitter): the server answers continuity cannot_tell on the finding and the grade (notGraded, pass: false), and a cable row
// status unknown with far-end-not-confirmed. The fields are new on the server; stubbed results stand in for them here.
describe('page: cannot tell is a caution, never Pass or Fail, and not the same as Not graded or an unchecked pass', () => {
  const ctFinding = (): Finding => ({ trace_id: 't1', event_id: 'e3', outcome: 'end_of_fiber', reaches_expected: null, continuity: 'cannot_tell' });
  const ctGrade = (): Grade => ({ trace_id: 't1', grade: { pass: false, notGraded: true, continuity: 'cannot_tell' } });

  it('effectivePass: cannot tell is null, a break still fails above it, no field changes nothing', () => {
    const { api } = rig();
    assert.equal(api.effectivePass(true, false, false, true), null);
    assert.equal(api.effectivePass(false, false, true, true), null);
    assert.equal(api.effectivePass(false, true, true, true), false);
    assert.equal(api.effectivePass(true, false, false), true);
  });

  it('the finding or the grade saying cannot tell: the bar reads Cannot tell, a caution, not the grade\'s pass: false', () => {
    for (const r of [rig({ finding: ctFinding() }), rig({ grade: ctGrade() }), rig({ grade: ctGrade(), finding: ctFinding() }), rig({ grade: grade(true), finding: ctFinding() })]) {
      const v = r.api.openVerdict();
      assert.equal(v.pass, null);
      assert.equal(v.cannotTell, true);
      assert.deepEqual(r.api.verdictLabel(v), { word: 'Cannot tell', tone: 'caution' });
    }
    assert.equal(rig({ grade: grade(true), finding: ctFinding(), findingStale: true }).api.openVerdict().cannotTell, false, 'not from an out-of-date finding');
    assert.equal(rig({ grade: grade(true), finding: finding('end_of_fiber', null) }).api.openVerdict().cannotTell, false, 'no field: as before');
  });

  it('three states, three words: cannot tell, not graded, pass with no length check', () => {
    const { api } = rig();
    assert.deepEqual(api.verdictLabel({ pass: null, broke: false, lenChecked: false, stale: false, notGraded: true, cannotTell: true }), { word: 'Cannot tell', tone: 'caution' });
    assert.deepEqual(api.verdictLabel({ pass: null, broke: false, lenChecked: false, stale: false, notGraded: true, cannotTell: false }), { word: 'Not graded', tone: 'neutral' });
    assert.deepEqual(api.verdictLabel({ pass: true, broke: false, lenChecked: false, stale: false, notGraded: false, cannotTell: false }), { word: 'Pass, length not checked', tone: 'neutral' });
    const why = /var CANNOT_TELL_DETAIL = '([^']+)'/.exec(js)?.[1] ?? '';
    const ng = /var NOT_GRADED_WHY = '([^']+)'/.exec(js)?.[1] ?? '';
    assert.ok(why && ng && why !== ng, 'different sentences');
    assert.match(why, /cannot separate a break from a healthy far end/);
  });

  it('the list entry and the tally follow the bar', () => {
    const r = rig({ grade: ctGrade() }, { pf: true, gp: true });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, null);
    assert.equal(r.entry.ct, true);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Cannot tell', tone: 'caution' });
    assert.deepEqual(r.api.entryLabel({ pf: false, ct: true, ng: true }), { word: 'Cannot tell', tone: 'caution' });
  });

  it('every place reads it: the cable rows (status unknown + far-end-not-confirmed), the grade panel, the result area, the card', () => {
    const fn = (name: string) => { const i = js.indexOf(`function ${name}(`); const j = js.indexOf('\n  function ', i + 10); return js.slice(i, j < 0 ? undefined : j); };
    assert.match(js, /row\.status === 'unknown' && Array\.isArray\(row\.flags\) && row\.flags\.indexOf\('far-end-not-confirmed'\) >= 0/);
    assert.match(fn('renderCable'), /effectivePass\(!!g\.pass, ce && ce\.brk, isNotGraded\(g\), rct\)/);
    assert.match(fn('renderCable'), /text: 'Cannot tell'/);
    assert.match(fn('renderGrade'), /isCannotTell\(gr\)/);
    assert.match(fn('renderResult'), /v\.cannotTell\) why\.textContent = CANNOT_TELL_WHY/);
    assert.match(fn('renderResult'), /isCannotTell\(f\) && !state\.findingStale && ask && ask\.headline\) h2\.textContent = idText\(askText\(ask\.headline\)\)/, 'the server\'s headline');
    assert.match(fn('cardVerdict'), /text: 'Cannot tell'/);
    assert.match(fn('renderResult'), /var showExp = [^;]*!v\.cannotTell/, 'no offer of the expected length when the length is a cannot-tell, not a missing number');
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
    assert.match(fn('renderGradeHint'), /verdictLabel\(v\)/);
    assert.match(fn('renderGrade'), /renderGradeHint\(\)/);
    assert.match(fn('renderResult'), /renderGradeHint\(\)/, 'a new finding redraws the hint too');
    assert.doesNotMatch(fn('renderGrade'), /g\.grade\.pass \? 'Pass'/);
    assert.match(fn('renderCable'), /effectivePass\(/);
    assert.match(fn('renderCable'), /verdictLabel\(/);
    assert.match(fn('cardVerdict'), /verdictLabel\(openVerdict\(\)\)/);
    assert.doesNotMatch(fn('renderCable'), /ce\.pf = !!g\.pass/);
  });

  it('the confidence of a position is never green', () => {
    assert.match(js, /var CONF_BADGE = \{ high: 'b-neutral'/);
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
    assert.match(s, /entryLabel\(x\)/, 'the badge words come from the same label as the bar');
    assert.doesNotMatch(s, /text: 'Pass' \}/, 'no green Pass written by hand');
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
