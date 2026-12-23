/**
 * "Cannot tell" is one decision (src/trace/continuity.ts), and every surface that gives a verdict carries
 * it: the fault finding (/v1/ask), the grade (/v1/traces/:id/grade with an expected length), the fiber PDF
 * and CSV, and the cable batch and its files. No PASS anywhere for a fiber the trace does not show
 * reaching its expected length. Simulated shots only (test/end-grid-cases.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inflateSync } from 'node:zlib';
import { buildApp } from '../src/http/app.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { cable, cableFile, cablePass, fiberFile, gradeTrace } from '../src/tools/workbench.js';
import { allGridCases } from './end-grid-cases.js';
import { KEY, testConfig, testCtx } from './service-doubles.js';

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

const cell = (name: string) => {
  const c = allGridCases().find((x) => x.name === name);
  assert.ok(c, name);
  return c!;
};
// a healthy 60 km fiber whose backscatter fades at about 46 km at 10 ns, with an angled far end the shot cannot see
const FADING = cell('healthy 60 km at 10 ns, fades at about 46 km, angled far end at 60 km');
const FADING_NO_END_FLAG = cell('review 3: 60 km at 10 ns, fades at about 45 km, no end flag, last table event at the fade, angled far end');
const LEN = 60000;

describe('cannot tell on every verdict surface', () => {
  it('the finding, the grade and the fiber PDF and CSV: cannot_tell, no PASS', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const id = (await analyzeBytes(ctx, FADING.bytes(), 'f.sor')).stored.id;
    const f = await findFault(ctx, { traceId: id, expectedLengthM: LEN });
    assert.equal(f.continuity, 'cannot_tell');
    assert.equal(f.grade, null);
    const g = await gradeTrace(ctx, id, { expected_length_m: LEN });
    assert.equal(g.grade.continuity, 'cannot_tell');
    assert.equal(g.grade.notGraded, true);
    assert.equal(g.grade.pass, false);
    assert.match(g.grade.summary, /^NOT GRADED/);
    // without an expected length the trace has to show the end itself, and here the light fades 14 km short of it: no PASS either (2.4.1)
    const alone = (await gradeTrace(ctx, id, {})).grade;
    assert.deepEqual([alone.pass, alone.notGraded, alone.continuity], [false, true, 'cannot_tell'], alone.summary);
    const pdf = pdfText((await fiberFile(ctx, id, 'pdf', { expected_length_m: LEN })).bytes);
    assert.ok(pdf.length > 100, 'the PDF has text');
    assert.doesNotMatch(pdf, /PASS|checks pass/);
    assert.match(pdf, /far end is not confirmed|not graded/i);
    const csv = Buffer.from((await fiberFile(ctx, id, 'csv', { expected_length_m: LEN })).bytes).toString();
    assert.doesNotMatch(csv, /PASS|,pass,|checks pass/);
  });

  it('the cable batch and its files: not graded, not reaching, not failing', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const ids: string[] = [];
    for (const c of [FADING, FADING_NO_END_FLAG]) ids.push((await analyzeBytes(ctx, c.bytes(), 'c.sor')).stored.id);
    for (const exp of [{ expected_length_m: LEN }, {}]) {
      const r = await cable(ctx, { trace_ids: ids, ...exp });
      for (const row of r.summary.rows) {
        assert.notEqual(row.status, 'reaches-end', JSON.stringify(exp));
        assert.ok(row.flags.includes('far-end-not-confirmed') || row.status !== 'short', JSON.stringify(row.flags));
      }
      for (const id of ids) assert.equal(cablePass(r.grades[id]), null, 'not graded: ' + JSON.stringify(r.grades[id]).slice(0, 200));
    }
    const csv = Buffer.from((await cableFile(ctx, { trace_ids: ids, expected_length_m: LEN, format: 'csv' })).bytes).toString();
    assert.doesNotMatch(csv, /PASS|,pass,|checks pass/);
    const pdf = pdfText((await cableFile(ctx, { trace_ids: ids, expected_length_m: LEN, format: 'pdf' })).bytes);
    // (the summary tiles count: "0 PASS", "0 pass, 0 fail, 2 not graded")
    assert.doesNotMatch(pdf, /[1-9]\d* PASS|[1-9]\d* pass,|checks pass/);
    assert.match(pdf, /2 not graded/);
  });

  it('over HTTP: /v1/ask says continuity cannot_tell; /grade with expected_length_m is not graded and records no grade', async () => {
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: defaultDeps(testConfig({})), logger: false });
    try {
      const auth = { authorization: `Bearer ${KEY}` };
      const up = (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(FADING.bytes()) })).json() as { id: string };
      const ask = (await app.inject({ method: 'POST', url: '/v1/ask', headers: auth, payload: { trace_id: up.id, deterministic_only: true, expected_length_m: LEN } })).json() as { finding: { continuity?: string }; grade: unknown; answer: string };
      assert.equal(ask.finding.continuity, 'cannot_tell');
      assert.equal(ask.grade, null);
      assert.doesNotMatch(ask.answer, /PASS/);
      const g = await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/grade`, headers: auth, payload: { expected_length_m: LEN } });
      assert.equal(g.statusCode, 200);
      const gr = (g.json() as { grade: { pass: boolean; notGraded?: true; continuity?: string } }).grade;
      assert.deepEqual([gr.pass, gr.notGraded, gr.continuity], [false, true, 'cannot_tell']);
      const list = (await app.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown }> };
      assert.equal(list.traces.find((x) => x.id === up.id)?.graded, null);
    } finally {
      await app.close();
    }
  });
});
