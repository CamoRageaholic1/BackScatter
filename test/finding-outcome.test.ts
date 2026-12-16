/**
 * The outcome of a fault finding (src/tools/finding.ts): a healthy fiber's far end is not a break, a fiber
 * that reaches its expected length says "No break found", a marginal connector is an event of concern and
 * never a break, and a fiber that ends short of its expected length is a break with a FAIL verdict. The AI
 * agree path (Chat Completions and the Anthropic Messages API mocks) returns the same outcome, headline,
 * verdict and next steps as the deterministic answer. Simulated shots only (src/multi/sim.ts).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { deterministicAsk } from '../src/agent/deterministic.js';
import { startAnthropicMockServer } from '../src/agent/anthropicMockServer.js';
import { runAgent } from '../src/agent/loop.js';
import { startMockModelServer, type MockServer } from '../src/agent/mockServer.js';
import { simShot } from '../src/multi/sim.js';
import { defaultDeps } from '../src/tools/deps.js';
import { findFault } from '../src/tools/finding.js';
import { analyzeBytes } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { testConfig, testCtx } from './service-doubles.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

// A 1 km launch box, the A connector, 7 km of fiber with one good splice, an open far end.
const link = (aConnectorReflDb: number) => ({
  elements: [
    { t: 'fiber', len: 1000, type: 'G652D', label: 'launch box' },
    { t: 'connector', loss: 0.2, refl: aConnectorReflDb, label: 'A connector' },
    { t: 'fiber', len: 4000, type: 'G652D' },
    { t: 'splice', loss: 0.05, label: 'SC-1' },
    { t: 'fiber', len: 3000, type: 'G652D' },
    { t: 'end', refl: -14.7 },
  ],
});
const HEALTHY = simShot(link(-55), { lambda: 1550, pulseNs: 100, seed: 11 });
const MARGINAL = simShot(link(-34.5), { lambda: 1550, pulseNs: 100, seed: 12 });
const FIBER_M = 7000;

const BREAK_WORDS = /^Break|Look for a break|most likely break/i;

let mock: MockServer;
let anth: MockServer;
before(async () => {
  mock = await startMockModelServer({ apiKey: 'mock-key' });
  anth = await startAnthropicMockServer({ apiKey: 'mock-key' });
});
after(async () => {
  await mock.close();
  await anth.close();
});

function ctxFor(env: Record<string, string> = {}): ServiceCtx {
  return testCtx(env, defaultDeps(testConfig(env)));
}
const chatCtx = () => ctxFor({ AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'mock-key', BEDROCK_MANTLE_BASE_URL: mock.url, AGENT_ALLOW_NON_AWS: 'true' });
const anthCtx = () => ctxFor({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'mock-key', ANTHROPIC_BASE_URL: anth.url, AGENT_ALLOW_NON_AWS: 'true' });

async function load(ctx: ServiceCtx, shot: { bytes: Uint8Array }): Promise<string> {
  return (await analyzeBytes(ctx, shot.bytes, 'sim.sor')).stored.id;
}

interface Case {
  name: string;
  shot: { bytes: Uint8Array };
  expectedLengthM?: number;
  outcome: string;
  check: (r: { headline: string; answer: string; nextSteps: string[]; grade: { pass: boolean; summary: string } | null }) => void;
}

const CASES: Case[] = [
  {
    name: 'healthy fiber, no expected length: the end of the light, no break claim, no FAIL verdict',
    shot: HEALTHY,
    outcome: 'end_of_fiber',
    check: (r) => {
      assert.match(r.headline, /^Far end of the light at .*This is not proof of a break; enter the expected length to check for one\.$/);
      assert.ok(!BREAK_WORDS.test(r.headline) && !r.nextSteps.some((s) => BREAK_WORDS.test(s)), r.answer);
      assert.notEqual(r.grade?.pass, false, `no FAIL without a basis: ${r.grade?.summary}`);
    },
  },
  {
    name: 'healthy fiber that reaches its expected length: No break found',
    shot: HEALTHY,
    expectedLengthM: FIBER_M,
    outcome: 'reaches_expected',
    check: (r) => {
      assert.match(r.headline, /^No break found: the fiber reaches its expected length/);
      assert.ok(!BREAK_WORDS.test(r.headline) && !r.nextSteps.some((s) => BREAK_WORDS.test(s)), r.answer);
      assert.notEqual(r.grade?.pass, false, `no FAIL without a basis: ${r.grade?.summary}`);
    },
  },
  {
    name: 'a marginal launch connector on a fiber that reaches its length: an event of concern, not a break',
    shot: MARGINAL,
    expectedLengthM: FIBER_M,
    outcome: 'event_of_concern',
    check: (r) => {
      assert.match(r.headline, /^No break found: the fiber reaches its expected length .*Marginal event, not a break: the connector at the launch end/);
      assert.match(r.headline, /reflectance reads -3\d\.\d dB, just over the -35\.0 dB limit \(marginal\)/);
      assert.ok(!/^Break|fault/i.test(r.headline), r.headline);
      assert.ok(!r.nextSteps.some((s) => BREAK_WORDS.test(s)));
      // the verdict is the grade's, with its reason
      if (r.grade && !r.grade.pass) assert.match(r.answer, /Verdict: FAIL: .*reflectance/);
    },
  },
  {
    name: 'a fiber that ends short of its expected length: a break, FAIL with the reason',
    shot: HEALTHY,
    expectedLengthM: 12000,
    outcome: 'break',
    check: (r) => {
      assert.match(r.headline, /^Break: the light ends at .* short of the expected length/);
      assert.equal(r.grade?.pass, false);
      assert.match(r.answer, /Verdict: FAIL: the fiber ends at .*no continuity \(break\)/);
      // (a plain +/-, or the one-sided range a reflection's tail leaves: round eleven, R1)
      assert.ok(r.nextSteps.some((s) => /^Look for (?:a break about|the break at .*; if the fiber is whole there, on to )/.test(s)));
    },
  },
];

describe('fault finding outcome', () => {
  for (const c of CASES) {
    it(`deterministic: ${c.name}`, async () => {
      const ctx = ctxFor();
      const traceId = await load(ctx, c.shot);
      const f = await findFault(ctx, { traceId, expectedLengthM: c.expectedLengthM });
      assert.equal(f.outcome, c.outcome, `${f.point.event.type} ${f.point.event.id}`);
      if (c.outcome === 'event_of_concern') {
        assert.equal(f.concern?.check, 'reflectance');
        assert.equal(f.concern?.marginal, true);
      }
      const r = await deterministicAsk(ctx, { traceId, expectedLengthM: c.expectedLengthM });
      assert.equal(r.outcome, c.outcome);
      assert.equal(r.finding?.outcome, c.outcome);
      assert.equal(r.finding?.concern?.marginal ?? null, c.outcome === 'event_of_concern' ? true : null);
      assert.ok(r.answer.startsWith(r.headline), 'the answer starts with the headline');
      assert.ok(!r.answer.includes(String.fromCharCode(0x2014)), 'no em dash');
      c.check(r);
    });

    for (const [api, mk] of [['chat', chatCtx], ['anthropic', anthCtx]] as const) {
      it(`AI agrees (${api}): ${c.name}`, async () => {
        const ctx = mk();
        const traceId = await load(ctx, c.shot);
        const r = await runAgent(ctx, { traceId, note: 'Customers down.', expectedLengthM: c.expectedLengthM }, { model: 'mock-good', ...(api === 'chat' ? { api: 'chat' as const } : {}) });
        assert.equal(r.fallback, false, r.fallbackReason ?? '');
        assert.equal(r.disagreement, false);
        assert.equal(r.finding?.source, 'model');
        const det = await deterministicAsk(ctx, { traceId, expectedLengthM: c.expectedLengthM });
        assert.equal(r.outcome, c.outcome);
        assert.equal(r.headline, det.headline);
        assert.equal(r.answer, det.answer, 'the answer is the deterministic one');
        assert.deepEqual(r.nextSteps, det.nextSteps);
        assert.deepEqual(r.grade, det.grade);
        c.check(r);
      });
    }
  }
});

describe('one basis for every distance in the answer, verdict and grade text', () => {
  it('a trace with a launch cable and an expected length states the same expected length in headline and verdict, and labels the OTDR reading', async () => {
    const { readFileSync } = await import('node:fs');
    const ctx = ctxFor();
    const bytes = new Uint8Array(readFileSync(new URL('./fixtures/sor/example2-exfo-maxtester730c.sor', import.meta.url)));
    const traceId = (await analyzeBytes(ctx, bytes, 'exfo.sor')).stored.id;
    const r = await deterministicAsk(ctx, { traceId, expectedLengthM: 8000 });
    assert.equal(r.outcome, 'break');
    const head = /short of the expected length \(([\d,]+) ft/.exec(r.headline);
    const verdict = /short of the expected length \(([\d,]+) ft past the end of the launch cable\)/.exec(r.grade?.summary ?? '');
    assert.ok(head && verdict, `${r.headline} / ${r.grade?.summary}`);
    assert.equal(head[1], verdict[1], 'the headline and the verdict state the expected length on one basis');
    assert.equal(head[1], '26,247', '8000 m past the launch cable, not the 9000 m the OTDR port would read');
    assert.match(r.grade?.summary ?? '', /the fiber ends at [\d,]+ ft past the end of the launch cable \(the OTDR reads [\d,]+ ft\)/);
    assert.ok(!/26,740/.test(r.answer), 'the OTDR-port value of the expected end is not printed');
  });
});
