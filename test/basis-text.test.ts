/**
 * Distances in quality and report text name their basis: positions are OTDR readings (labeled when a launch
 * cable is present), and the expected length in a quality finding is past the launch cable like the answer's.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes } from '../src/tools/service.js';
import { traceQuality } from '../src/tools/workbench.js';
import { testConfig, testCtx } from './service-doubles.js';

describe('basis text', () => {
  it('quality findings with positions say they are OTDR readings when a launch cable is present', async () => {
    const ctx = testCtx({}, defaultDeps(testConfig({})));
    const bytes = new Uint8Array(readFileSync(new URL('./fixtures/sor/example2-exfo-maxtester730c.sor', import.meta.url)));
    const stored = (await analyzeBytes(ctx, bytes, 'exfo.sor')).stored;
    assert.equal(stored.trace.launch?.detected, true);
    const q: any = await traceQuality(ctx, stored.id, { expected_length_m: 9000 });
    const findings: Array<{ code: string; message: string }> = q.findings ?? q.quality?.findings ?? q.report?.findings ?? [];
    assert.ok(findings.length > 0);
    const positional = findings.filter((f) => ['ghost', 'saturated-reflection', 'merged-events', 'pulse-too-wide', 'event-in-dead-zone'].some((c) => f.code.includes(c)));
    for (const f of positional) assert.ok(f.message.startsWith('OTDR readings: '), `${f.code}: ${f.message}`);
    assert.ok(positional.length > 0, 'the ghost finding carries positions');
    const range = findings.find((f) => f.code === 'range-too-short');
    assert.match(range?.message ?? '', /long, measured from the OTDR port with the launch cable included\./);
    assert.ok(!/\(from the OTDR port\)/.test(range?.message ?? ''));
    const avg = findings.find((f) => f.code === 'short-averaging');
    assert.match(avg?.message ?? '', /a [\d,.]+ (?:ft|m|km)(?: \([\d.]+ mi\))? fiber, measured from the OTDR port\. At least \d+ s is needed here/);
    assert.ok(!/\(from the OTDR port\)/.test(avg?.message ?? ''));
    const noise = findings.find((f) => f.code === 'end-in-noise');
    if (noise) assert.match(noise.message, /past the end of the launch cable/);
  });
});
