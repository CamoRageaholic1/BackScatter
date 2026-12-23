/**
 * describe_event applies the same gainer rule as find_fault (possibleGainers): an event named by the caller
 * on a one-way gainer shot, such as the model's alternative after a disagreement, carries the gainer
 * warning and low confidence; the same view of a trace with no gainer keeps its normal confidence.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.js';
import { makeCases, type EvalCase } from '../src/eval/make-cases.js';
import { TraceStore } from '../src/store.js';
import { defaultDeps } from '../src/tools/deps.js';
import { DARK_BREAK_WARNING, describeEvent, findFault } from '../src/tools/finding.js';
import { analyzeBytes, makeAnalyzer } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { ctxOver } from './service-doubles.js';

let dir = '';
let cases: EvalCase[] = [];
let ctx: ServiceCtx;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bsx-gainer-'));
  cases = makeCases({ outDir: dir, scenarios: ['gainer', 'squirrel-tax'] }).cases;
  const config = loadConfig({ AUTH_MODE: 'apikey', API_KEYS: 'k'.repeat(40), LOG_LEVEL: 'silent' });
  const deps = defaultDeps(config);
  const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 100, maxBytes: 1 << 30, persistDir: null, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  ctx = ctxOver(config, store, deps, 'test');
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function load(c: EvalCase) {
  const { stored } = await analyzeBytes(ctx, new Uint8Array(readFileSync(join(dir, c.file))), c.file);
  return stored.id;
}

describe('describe_event: gainer check', () => {
  it('a one-way gainer shot: the pick named through describe_event is flagged like find_fault flags it', async () => {
    const c = cases.find((x) => x.scenario === 'gainer' && x.variant === 'ideal')!;
    const traceId = await load(c);
    const ff = await findFault(ctx, { traceId, expectedLengthM: c.expectedLengthM });
    assert.equal(ff.confidence, 'low');
    assert.ok(ff.warnings.some((w) => /^Possible gainer at /.test(w)), 'find_fault flags it');

    const de = await describeEvent(ctx, { traceId, eventId: ff.fault.event.id, expectedLengthM: c.expectedLengthM });
    assert.equal(de.how, 'describe_event');
    assert.equal(de.confidence, 'low');
    assert.ok(de.warnings.some((w) => /^Possible gainer at /.test(w)), de.warnings.join(' | '));
    assert.ok(de.nextSteps.some((s) => /other end/.test(s)), 'the other-end step');
    assert.deepEqual(de.warnings.filter((w) => /^Possible gainer/.test(w)), ff.warnings.filter((w) => /^Possible gainer/.test(w)), 'the same gainer text');
  });

  it('a break or the far end is never flagged, and a trace with no gainer keeps medium confidence', async () => {
    const g = cases.find((x) => x.scenario === 'gainer' && x.variant === 'ideal')!;
    const end = await describeEvent(ctx, { traceId: await load(g), eventId: 'end', expectedLengthM: g.expectedLengthM });
    assert.equal(end.confidence, 'medium');
    assert.ok(!end.warnings.some((w) => /gainer/i.test(w)));

    const c = cases.find((x) => x.scenario === 'squirrel-tax' && x.variant === 'ideal')!;
    const traceId = await load(c);
    const ff = await findFault(ctx, { traceId, expectedLengthM: c.expectedLengthM });
    assert.ok(!ff.warnings.some((w) => /gainer/i.test(w)), 'no gainer on this shot');
    const de = await describeEvent(ctx, { traceId, eventId: ff.fault.event.id, expectedLengthM: c.expectedLengthM });
    // (a break with no reflection of its own is low since 2.4.1: a splitter with weak branches looks the same)
    assert.equal(de.confidence, 'low');
    assert.ok(de.warnings.includes(DARK_BREAK_WARNING));
    assert.ok(!de.warnings.some((w) => /gainer/i.test(w)));
  });
});
