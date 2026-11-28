/**
 * A grade with no graded check is "not graded", never "PASS: 0 checks". The default profile has no limits
 * at 1490 or 1650 nm, so a plain fiber there (no events in the span) grades nothing. Simulated shots only.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deterministicAsk } from '../src/agent/deterministic.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import { buildApp } from '../src/http/app.js';
import { callTool } from '../src/tools/defs.js';
import { cable, cableFile, fiberFile, gradeTrace } from '../src/tools/workbench.js';
import { KEY, testConfig, testCtx } from './service-doubles.js';

const plain = (lenM: number) => ({ elements: [{ t: 'fiber', len: lenM }, { t: 'end', refl: -14.7 }] });

describe('nothing graded is not a failure either', () => {
  const two = () => [simShot(plain(5000), { lambda: 1650, pulseNs: 100, seed: 2 }, { fiberId: '1' }), simShot(plain(5000), { lambda: 1650, pulseNs: 100, seed: 3 }, { fiberId: '2' })];

  it('two clean 1650 nm fibers in the cable batch: not graded, 0 failing (service, MCP tool, CSV)', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const ids: string[] = [];
    for (const s of two()) ids.push((await analyzeBytes(ctx, s.bytes, 'c.sor')).stored.id);
    const c = await cable(ctx, { trace_ids: ids });
    for (const id of ids) assert.ok('notGraded' in c.grades[id] && (c.grades[id] as { notGraded?: true }).notGraded === true);
    const r = await callTool('cable_summary', { trace_ids: ids }, ctx, 'mcp');
    assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
    const out = (r as unknown as { output: { summary: string; data: { rows: Array<{ pass: boolean | null }> } } }).output;
    assert.match(out.summary, /2 fibers, 0 failing/);
    assert.ok(out.data.rows.every((x) => x.pass === null));
    const csv = Buffer.from((await cableFile(ctx, { trace_ids: ids, format: 'csv' })).bytes).toString();
    assert.doesNotMatch(csv, /fail/i, csv.slice(0, 400));
  });

  it('the trace list does not record "not graded" as a failed grade', async () => {
    const app = await buildApp({ config: testConfig({ RATE_LIMIT_BURST: '1000', RATE_LIMIT_PER_MIN: '10000' }), deps: defaultDeps(testConfig({})), logger: false });
    try {
      const auth = { authorization: `Bearer ${KEY}` };
      const up = (await app.inject({ method: 'POST', url: '/v1/traces', headers: { ...auth, 'content-type': 'application/octet-stream' }, payload: Buffer.from(two()[0].bytes) })).json() as { id: string };
      const g = await app.inject({ method: 'POST', url: `/v1/traces/${up.id}/grade`, headers: auth, payload: {} });
      assert.equal(g.statusCode, 200);
      assert.equal((g.json() as { grade: { notGraded?: true } }).grade.notGraded, true);
      const list = (await app.inject({ method: 'GET', url: '/v1/traces', headers: auth })).json() as { traces: Array<{ id: string; graded: unknown }> };
      assert.equal(list.traces.find((x) => x.id === up.id)?.graded, null);
    } finally {
      await app.close();
    }
  });
});

describe('nothing graded is not a pass', () => {
  for (const lambda of [1490, 1650]) {
    it(`${lambda} nm plain fiber: NOT GRADED, no verdict in the finding, no PASS in the report`, async () => {
      const ctx = testCtx({}, defaultDeps(testConfig({})));
      const id = (await analyzeBytes(ctx, simShot(plain(5000), { lambda, pulseNs: 100, seed: 2 }).bytes, 'g.sor')).stored.id;
      const g = await gradeTrace(ctx, id, {});
      assert.equal(g.grade.checks.filter((c) => c.pass !== null).length, 0, 'the default profile grades nothing here');
      assert.equal(g.grade.notGraded, true);
      assert.equal(g.grade.pass, false);
      assert.match(g.grade.summary, /^NOT GRADED: no check could be graded/);
      assert.doesNotMatch(g.grade.summary, /PASS/);
      const f = await findFault(ctx, { traceId: id, expectedLengthM: 5000 });
      assert.equal(f.grade, null, 'no verdict rather than PASS: 0 checks');
      assert.equal(f.outcome, 'reaches_expected');
      const a = await deterministicAsk(ctx, { traceId: id, expectedLengthM: 5000 });
      assert.doesNotMatch(a.answer, /PASS/);
      const csv = Buffer.from((await fiberFile(ctx, id, 'csv')).bytes).toString();
      assert.match(csv, /distance/i, 'the events CSV');
      assert.doesNotMatch(csv, /PASS/);
      // a break is still a FAIL there: the ends-short check needs no profile limit
      const b = await findFault(ctx, { traceId: id, expectedLengthM: 9000 });
      assert.equal(b.outcome, 'break');
      assert.equal(b.grade?.pass, false);
    });
  }

  it('control: 1550 nm, the same fiber, still PASS on its graded checks', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const id = (await analyzeBytes(ctx, simShot(plain(5000), { lambda: 1550, pulseNs: 100, seed: 2 }).bytes, 'g.sor')).stored.id;
    const g = await gradeTrace(ctx, id, {});
    assert.equal(g.grade.pass, true);
    assert.equal(g.grade.notGraded, undefined);
    assert.match(g.grade.summary, /^PASS: [1-9]/);
  });
});
