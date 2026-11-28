// Two states with no verdict, as the server answers them (fields read defensively: a reply without them behaves as before):
//   not graded: the grade has no graded check at all (a plain fiber shot at 1490 or 1650 nm): grade.notGraded true, pass false;
//   cannot tell: the trace cannot separate a break from a healthy far end: finding.continuity or grade.continuity 'cannot_tell'
//     (the grade also notGraded, pass false), and on a cable row status unknown with the far-end-not-confirmed flag.
// Neither may ever read Pass or Fail on the page: not in the result area, the trace list badge and tally, the Grade settings hint
// and panel, the fault card or the cable rows. A break still fails. Stubbed replies stand in for the server; the pure part of
// app.js is between the <verdict> markers, as in web-verdict.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { join } from 'node:path';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { allGridCases } from './end-grid-cases.js';
import { KEY, testConfig } from './service-doubles.js';

// PAGE_JS: another copy of app.js, to prove a mutation is caught (as in test/page-dom.ts).
const js = readFileSync(process.env.PAGE_JS || join(process.cwd(), 'src/web/static/app.js'), 'utf8');
const src = /\/\/ <verdict>([\s\S]*?)\/\/ <\/verdict>/.exec(js)?.[1] ?? '';

type Finding = { trace_id: string; event_id: string; outcome: string; reaches_expected?: boolean | null; continuity?: string };
type GradeReply = { trace_id: string; grade: { pass: boolean; notGraded?: boolean; continuity?: string; checks?: Array<{ pass: boolean | null }> } };
type Entry = { id: string; pf: boolean | null; gp: boolean | null; brk: boolean; ng?: boolean; ct?: boolean };
type State = { traceId: string; grade: GradeReply | null; finding: Finding | null; findingStale: boolean; gradeStale: boolean; gradeErr: string | null };
type V = { broke: boolean; pass: boolean | null; notGraded?: boolean; cannotTell?: boolean };
type Label = { word: string; tone: string };
type Api = {
  effectivePass: (g: boolean | null | undefined, broke: boolean, notGraded?: boolean, cannotTell?: boolean) => boolean | null;
  openVerdict: () => V; syncOpenPf: () => void; verdictLabel: (v: V) => Label; entryLabel: (x: Partial<Entry>) => Label;
  isNotGraded: (g: unknown) => boolean; isCannotTell: (x: unknown) => boolean; rowCannotTell: (row: unknown) => boolean;
};

function rig(over: Partial<State> = {}, ent: Partial<Entry> = {}) {
  const state: State = { traceId: 't1', grade: null, finding: null, findingStale: false, gradeStale: false, gradeErr: null, ...over };
  const entry: Entry = { id: 't1', pf: null, gp: null, brk: false, ...ent };
  const make = new Function('state', 'gradeNow', 'findingEvent', 'sessionEntry', 'renderSession',
    `${src}\nreturn { effectivePass: effectivePass, openVerdict: openVerdict, syncOpenPf: syncOpenPf, verdictLabel: verdictLabel, entryLabel: entryLabel, isNotGraded: isNotGraded, isCannotTell: isCannotTell, rowCannotTell: rowCannotTell };`);
  const api = make(
    state,
    () => (state.grade && state.grade.trace_id === state.traceId ? state.grade : null),
    () => (state.finding && state.finding.trace_id === state.traceId ? { id: state.finding.event_id } : null),
    (id: string) => (id === entry.id ? entry : null),
    () => { /* the list redraws */ },
  ) as Api;
  return { state, entry, api };
}
const fn = (name: string): string => {
  const i = js.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  const j = js.indexOf('\n  function ', i + 10);
  return js.slice(i, j < 0 ? undefined : j);
};
const grade = (pass: boolean): GradeReply => ({ trace_id: 't1', grade: { pass } });
// Stubbed replies in the server's new shapes.
const notGradedReply = (): GradeReply => ({ trace_id: 't1', grade: { pass: false, notGraded: true, checks: [{ pass: null }, { pass: null }, { pass: null }] } });
const cannotTellGrade = (): GradeReply => ({ trace_id: 't1', grade: { pass: false, notGraded: true, continuity: 'cannot_tell', checks: [{ pass: null }] } });
const cannotTellFinding = (): Finding => ({ trace_id: 't1', event_id: 'sor-4', outcome: 'end_of_fiber', reaches_expected: null, continuity: 'cannot_tell' });
const breakFinding = (): Finding => ({ trace_id: 't1', event_id: 'sor-3', outcome: 'break', reaches_expected: false, continuity: 'break' });
const neither = (l: Label) => !/^(Pass|Fail)/.test(l.word) && l.tone !== 'ok' && l.tone !== 'bad';

describe('page: a grade with no graded check reads Not graded, never "Fail, 0 of 0" and never Pass', () => {
  it('has the verdict markers in app.js', () => assert.ok(src.includes('function effectivePass')));

  it('effectivePass: null for not graded, a break still fails above it, a missing field changes nothing', () => {
    const { api } = rig();
    assert.equal(api.effectivePass(false, false, true), null);
    assert.equal(api.effectivePass(true, false, true), null);
    assert.equal(api.effectivePass(false, true, true), false);
    assert.equal(api.effectivePass(false, false), false);
    assert.equal(api.effectivePass(true, false), true);
  });

  it('the result area, the hint and the card take their word from the open trace: Not graded', () => {
    const r = rig({ grade: notGradedReply() });
    const v = r.api.openVerdict();
    assert.equal(v.pass, null);
    assert.equal(v.notGraded, true);
    assert.deepEqual(r.api.verdictLabel(v), { word: 'Not graded', tone: 'neutral' });
  });

  it('the trace list badge and tally: Not graded, even where the entry read Pass before', () => {
    const r = rig({ grade: notGradedReply() }, { pf: true, gp: true });
    r.api.syncOpenPf();
    assert.equal(r.entry.pf, null);
    assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Not graded', tone: 'neutral' });
    assert.deepEqual(r.api.entryLabel({ pf: false, ng: true }), { word: 'Not graded', tone: 'neutral' }, 'never Fail');
  });

  it('a break with a not-graded reply still fails', () => {
    const r = rig({ grade: notGradedReply(), finding: breakFinding() });
    assert.equal(r.api.openVerdict().pass, false);
    assert.deepEqual(r.api.verdictLabel(r.api.openVerdict()), { word: 'Fail', tone: 'bad' });
  });

  it('every surface reads the mark: the result area, the Grade settings panel, the reloaded list, the cable rows', () => {
    assert.match(fn('renderResult'), /v\.notGraded/);
    assert.match(fn('renderResult'), /notGradedWhy\(gr\)/, 'its own sentence, not "0 of 0 graded checks fail"');
    assert.match(fn('renderGrade'), /isNotGraded\(gr\)/);
    assert.match(fn('renderGrade'), /'Not graded'/);
    assert.match(fn('renderGrade'), /if \(!gr\.pass && !ng/, 'no "Why it fails" list for a grade with nothing graded');
    assert.match(fn('traceRowEntry'), /pf: t\.graded && !isNotGraded\(t\.graded\)/);
    assert.match(fn('renderCable'), /isNotGraded\(g\), rct\)/);
    assert.match(fn('renderGradeHint'), /verdictLabel\(v\)/);
  });
});

describe('page: Cannot tell never reads Pass or Fail, and is not Not graded', () => {
  it('effectivePass: null for cannot tell, a break still fails above it', () => {
    const { api } = rig();
    assert.equal(api.effectivePass(true, false, false, true), null);
    assert.equal(api.effectivePass(false, false, true, true), null);
    assert.equal(api.effectivePass(false, true, true, true), false);
  });

  it('from the finding, the grade or both, over a passing grade or none: Cannot tell in the bar, the list and the tally', () => {
    const cases: Array<Partial<State>> = [
      { finding: cannotTellFinding() }, { grade: cannotTellGrade() }, { grade: cannotTellGrade(), finding: cannotTellFinding() },
      { grade: grade(true), finding: cannotTellFinding() },
    ];
    for (const st of cases) {
      const r = rig(st, { pf: true, gp: true });
      const v = r.api.openVerdict();
      assert.equal(v.pass, null, JSON.stringify(st));
      assert.equal(v.cannotTell, true);
      const l = r.api.verdictLabel(v);
      assert.equal(l.word, 'Cannot tell');
      assert.ok(neither(l), JSON.stringify(l));
      r.api.syncOpenPf();
      assert.equal(r.entry.pf, null);
      assert.equal(r.api.entryLabel(r.entry).word, 'Cannot tell');
    }
    const l = rig().api.entryLabel({ pf: false, ct: true, ng: true });
    assert.equal(l.word, 'Cannot tell', 'not Not graded');
    assert.ok(neither(l));
  });

  it('a failing grade stays Fail when the far end cannot be told too, and says both', () => {
    const failingCannotTell: GradeReply = { trace_id: 't1', grade: { pass: false, continuity: 'cannot_tell', checks: [{ pass: false }, { pass: true }] } };
    for (const st of [{ grade: grade(false), finding: cannotTellFinding() }, { grade: failingCannotTell }, { grade: failingCannotTell, finding: cannotTellFinding() }] as Array<Partial<State>>) {
      const r = rig(st, { pf: true, gp: true });
      const v = r.api.openVerdict();
      assert.equal(v.pass, false, JSON.stringify(st));
      assert.equal(v.cannotTell, true);
      assert.deepEqual(r.api.verdictLabel(v), { word: 'Fail, far end not confirmed', tone: 'bad' });
      r.api.syncOpenPf();
      assert.equal(r.entry.pf, false);
      assert.deepEqual(r.api.entryLabel(r.entry), { word: 'Fail, far end not confirmed', tone: 'bad' });
    }
    const { api } = rig();
    assert.equal(api.effectivePass(false, false, false, true), false, 'a failing grade is not replaced');
    assert.equal(api.effectivePass(true, false, false, true), null, 'only a Pass is');
  });

  it('an out-of-date cannot-tell finding is not taken as current', () => {
    assert.equal(rig({ grade: grade(true), finding: cannotTellFinding(), findingStale: true }).api.openVerdict().cannotTell, false);
  });

  it('its own sentence, apart from Not graded, and every surface reads it', () => {
    const ct = /var CANNOT_TELL_DETAIL = '([^']+)'/.exec(js)?.[1] ?? '';
    const ng = /var NOT_GRADED_WHY = '([^']+)'/.exec(js)?.[1] ?? '';
    assert.ok(ct && ng && ct !== ng);
    assert.match(ct, /cannot separate a break from a healthy far end/);
    assert.match(js, /row\.status === 'unknown' && Array\.isArray\(row\.flags\) && row\.flags\.indexOf\('far-end-not-confirmed'\) >= 0/, 'the cable row\'s mark');
    assert.match(fn('renderCable'), /'Cannot tell'/);
    assert.match(fn('renderGrade'), /isCannotTell\(gr\)/);
    assert.match(fn('renderResult'), /v\.cannotTell/);
    assert.match(fn('cardVerdict'), /'Cannot tell'/);
    assert.match(fn('renderSession'), /entryLabel\(x\)/);
    assert.match(fn('renderSession'), /' cannot tell'/, 'the tally counts it apart');
  });
});

describe('page: a reply without the new fields behaves as today', () => {
  it('pass, fail and a break read as before, and neither new state appears', () => {
    const pass = rig({ grade: grade(true) }).api;
    assert.equal(pass.openVerdict().pass, true);
    assert.match(pass.verdictLabel(pass.openVerdict()).word, /^Pass/);
    const fail = rig({ grade: grade(false) }).api;
    assert.equal(fail.openVerdict().pass, false);
    assert.equal(fail.verdictLabel(fail.openVerdict()).word, 'Fail');
    const brk = rig({ grade: grade(true), finding: { trace_id: 't1', event_id: 'sor-3', outcome: 'break' } }).api;
    assert.equal(brk.openVerdict().pass, false);
    for (const v of [pass.openVerdict(), fail.openVerdict(), brk.openVerdict()]) { assert.ok(!v.notGraded); assert.ok(!v.cannotTell); }
    assert.equal(rig().api.openVerdict().pass, null);
  });
});

describe('page: the grade knows the expected length', () => {
  it('the request carries it when the page has one; a server that does not know the field is asked again without it', () => {
    assert.match(fn('gradeRequest'), /b\.expected_length_m = exp/);
    assert.match(fn('runGrade'), /body = gradeRequest\(\)/);
    assert.match(fn('runGrade'), /err\.status === 400 && body\.expected_length_m !== undefined/);
    // A new expected length reaches the server at once: with a grade on screen by grading again (test/web-expected-length-rule.test.ts walks it).
    assert.match(js, /\$\('expected'\)\.addEventListener\('change', function \(\) \{\n    syncExpected\(\)/, 'a new expected length is sent at once');
    assert.match(fn('syncExpected'), /var send = gradeNow\(\) \? runGrade\(\) : api\('\/v1\/traces\/' \+ id \+ '\/expected-length', \{ method: 'PUT'/, 'a grade on screen is graded again; otherwise the length alone is written');
  });
});

// The same decisions fed with real replies from the server, built in-process with simulated shots only: a fiber that fades into
// the noise before an angled far end (cannot tell, test/end-grid-cases.ts), a clean 1650 nm fiber with nothing to grade, and a
// fiber that breaks short of its expected length. The page keeps the /v1/ask finding and the /grade reply as they arrive
// (state.finding, state.grade), so the rig takes them unchanged.
describe('page: the verdict on real server replies', () => {
  const auth = { authorization: `Bearer ${KEY}` };
  type Reply = { finding: Finding & { trace_id: string }; [k: string]: unknown };
  async function withApp(run: (a: Awaited<ReturnType<typeof buildApp>>) => Promise<void>) {
    const config = testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' });
    const a = await buildApp({ config, deps: defaultDeps(config), logger: false });
    try { await run(a); } finally { await a.close(); }
  }
  async function replies(a: Awaited<ReturnType<typeof buildApp>>, bytes: Uint8Array, expectedM?: number) {
    const up = (await a.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(bytes) })).json() as { id: string };
    const exp = expectedM ? { expected_length_m: expectedM } : {};
    const ask = (await a.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: up.id, deterministic_only: true, ...exp } })).json() as Reply;
    const gr = await a.inject({ method: 'POST', url: `/v1/traces/${up.id}/grade`, headers: auth, payload: exp });
    assert.equal(gr.statusCode, 200, gr.body);
    const grade = gr.json() as GradeReply;
    // The cable batch takes two or more fibers: a plain companion fiber rides along.
    const mate = (await a.inject({ method: 'POST', url: '/v1/traces?name=mate.sor', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(simShot({ elements: [{ t: 'fiber', len: 3000 }, { t: 'end', refl: -14.7 }] }, { lambda: 1550, seed: 11 }).bytes) })).json() as { id: string };
    const cab = (await a.inject({ method: 'POST', url: '/v1/cable', headers: auth, payload: { trace_ids: [up.id, mate.id] } })).json() as {
      summary: { rows: Array<{ traceId: string; status: string; flags?: string[] }> }; grades: Record<string, { pass?: boolean; error?: string }>;
    };
    return { id: up.id, ask, grade, cab };
  }
  // The open trace as the page holds it after Find the fault and Grade, and its cable row as renderCable decides it.
  function page(r: Awaited<ReturnType<typeof replies>>) {
    const x = rig({ traceId: r.id, finding: r.ask.finding, grade: r.grade }, { id: r.id, pf: true, gp: true });
    const v = x.api.openVerdict();
    x.api.syncOpenPf();
    const row = r.cab.summary.rows.find((q) => q.traceId === r.id);
    const g = r.cab.grades[r.id];
    const rct = x.api.rowCannotTell(row) || x.api.isCannotTell(g);
    const rowPass = !g || g.error ? null : x.api.effectivePass(!!g.pass, false, x.api.isNotGraded(g), rct);
    return { v, bar: x.api.verdictLabel(v), entry: x.api.entryLabel(x.entry), rowPass, rct };
  }

  it('a fiber that cannot tell (fades before an angled far end): Cannot tell in the bar, the list, the hint; no Pass or Fail in the cable row', async () => {
    const fading = allGridCases().find((c) => c.name === 'healthy 60 km at 10 ns, fades at about 46 km, angled far end at 60 km');
    assert.ok(fading, 'the simulated cannot-tell case');
    await withApp(async (a) => {
      const r = await replies(a, fading!.bytes(), 60000);
      assert.equal(r.ask.finding.continuity, 'cannot_tell', 'the real reply says cannot tell');
      assert.equal(r.grade.grade.continuity, 'cannot_tell');
      const p = page(r);
      assert.equal(p.v.pass, null);
      assert.equal(p.bar.word, 'Cannot tell');
      assert.ok(neither(p.bar), JSON.stringify(p.bar));
      assert.equal(p.entry.word, 'Cannot tell');
      assert.equal(p.rowPass, null, 'the cable row is neither Pass nor Fail');
    });
  });

  it('a clean 1650 nm fiber with nothing to grade: Not graded, never "Fail, 0 of 0" and never Pass', async () => {
    const shot = simShot({ elements: [{ t: 'fiber', len: 5000 }, { t: 'end', refl: -14.7 }] }, { lambda: 1650, pulseNs: 100, seed: 2 });
    await withApp(async (a) => {
      const r = await replies(a, shot.bytes);
      assert.equal(r.grade.grade.notGraded, true, 'the real reply is not graded');
      assert.equal((r.grade.grade.checks || []).filter((c) => c.pass !== null).length, 0, 'zero graded checks');
      const p = page(r);
      assert.equal(p.v.pass, null);
      assert.deepEqual(p.bar, { word: 'Not graded', tone: 'neutral' });
      assert.deepEqual(p.entry, { word: 'Not graded', tone: 'neutral' });
      assert.equal(p.rowPass, null);
    });
  });

  it('a real break short of its expected length: still Fail everywhere', async () => {
    const link = { elements: [{ t: 'fiber', len: 500 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 2500 }, { t: 'end', refl: -14.7 }] };
    await withApp(async (a) => {
      const r = await replies(a, simShot(link, { lambda: 1550, seed: 5 }).bytes, 9000);
      assert.equal(r.ask.finding.outcome, 'break');
      const p = page(r);
      assert.equal(p.v.pass, false);
      assert.deepEqual(p.bar, { word: 'Fail', tone: 'bad' });
      assert.deepEqual(p.entry, { word: 'Fail', tone: 'bad' });
    });
  });
});
