/**
 * What an ask or a review pins (ServiceCtx.pinned) is handed out only while the trace is still there. Once it is deleted
 * or has expired, no further tool call returns its data, nothing more about it goes to the AI service, and the reply is
 * the honest fallback or a 404 (SECURITY.md: a delete removes the trace at once). When the trace changed while the answer
 * was prepared, the reply says so in code's words. And the model cannot choose the length: its find_fault and
 * describe_event are computed at the ask's length, and the tool trace says which length was used.
 * Simulated plant only: 1 km launch, 3,200 m of fiber, a far end (a break at 8,000 m, not at no length).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startAnthropicMockServer } from '../src/agent/anthropicMockServer.js';
import { runAgent } from '../src/agent/loop.js';
import { startMockModelServer, type MockServer } from '../src/agent/mockServer.js';
import { reviewTrace } from '../src/agent/review.js';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import type { Principal } from '../src/principal.js';
import { TraceStore, type StoredTrace } from '../src/store.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { defaultDeps } from '../src/tools/deps.js';
import { analyzeBytes, getStored, makeAnalyzer, ServiceError } from '../src/tools/service.js';
import type { Deps, ServiceCtx } from '../src/tools/types.js';
import { ctxOver, KEY, testConfig } from './service-doubles.js';

const LINK = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3200 }, { t: 'end', refl: -30 }] };
const BYTES = simShot(LINK, { lambda: 1550, seed: 15 }).bytes;
const LONG = 8000;
const ANTHROPIC_KEY = 'sk-ant-mock-0123456789abcdef';
const CHANGED = /^The trace changed while this answer was prepared/;
const J = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

let bedrock: MockServer;
let anthropic: MockServer;
before(async () => {
  bedrock = await startMockModelServer({ apiKey: 'mock-key' });
  anthropic = await startAnthropicMockServer({ apiKey: ANTHROPIC_KEY });
});
after(async () => {
  await bedrock.close();
  await anthropic.close();
});
const agentEnv = () => ({ AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'mock-key', BEDROCK_MANTLE_BASE_URL: bedrock.url, BEDROCK_MODEL: 'mock-good', AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '0', DEFAULT_UNITS: 'm', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000' });
const reviewEnv = () => ({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: ANTHROPIC_KEY, ANTHROPIC_BASE_URL: anthropic.url, ANTHROPIC_REVIEW_MODEL: 'review-good', AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '0', REVIEW_ENABLED: 'true', DEFAULT_UNITS: 'm', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000' });

/** A memory driver that runs `after(n)` once its n-th get has returned: something landing right after a read. */
class AfterGet extends MemoryTraceRepo {
  gets = 0;
  hook: ((n: number, id: string) => void) | null = null;
  override async get(p: Principal, id: string): Promise<StoredTrace | null> {
    const r = await super.get(p, id);
    this.gets++;
    this.hook?.(this.gets, id);
    return r;
  }
}

async function rig(env: Record<string, string>, opts: { ttlMs?: number } = {}) {
  const config = testConfig(env);
  const deps: Deps = defaultDeps(config);
  const clock = { t: Date.UTC(2026, 10, 20, 12) };
  const store = new TraceStore({ ttlMs: opts.ttlMs ?? 3600_000, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0, now: () => clock.t });
  const repo = new AfterGet(store);
  const base: ServiceCtx = { ...ctxOver(config, store, deps, 'k0000000001'), repo };
  const { stored } = await analyzeBytes(base, BYTES, 'pin.sor', { launchM: 1000 });
  return { config, deps, store, repo, base, clock, id: stored.id, close: async () => { store.close(); await deps.close?.(); } };
}

describe('a deleted or expired trace is not handed out again, not even from the pin', () => {
  for (const how of ['deleted', 'expired'] as const) {
    it(`${how} after the model's first tool call: no later tool result and no further model call; the reply is the fallback`, async () => {
      const r = await rig(agentEnv(), { ttlMs: 60_000 });
      try {
        const ctx: ServiceCtx = { ...r.base, pinned: await getStored(r.base, r.id) };
        let gone = -1;
        const res = await runAgent(ctx, { traceId: r.id, note: 'where is it' }, {
          model: 'mock-explorer',
          api: 'chat',
          onEvent: (e) => {
            if (e.type !== 'tool' || gone >= 0) return;
            gone = bedrock.requests.length;
            if (how === 'deleted') void r.repo.delete(r.base.principal, r.id);
            else r.clock.t += 61_000;
          },
        });
        assert.ok(gone >= 0);
        assert.equal(await r.repo.get(r.base.principal, r.id), null, `the trace is ${how}`);
        assert.equal(bedrock.requests.length, gone, 'no model call after the trace went away');
        assert.deepEqual(res.toolTrace.map((t) => t.tool), ['analyze_trace'], 'nothing computed from it after that');
        assert.equal(res.fallback, true);
        assert.equal(res.finding, null);
        assert.match(res.headline, /^No finding: No trace /);
        // and every read through the pin answers 404 from now on
        await assert.rejects(getStored(ctx, r.id), (e: unknown) => e instanceof ServiceError && e.status === 404);
      } finally {
        await r.close();
      }
    });
  }

  it('a review whose trace is deleted between its pin and its provider call sends nothing and answers 404', async () => {
    const r = await rig(reviewEnv());
    try {
      // service level: pinned, deleted, then the review
      const ctx: ServiceCtx = { ...r.base, pinned: await getStored(r.base, r.id) };
      await r.repo.delete(r.base.principal, r.id);
      const before0 = anthropic.requests.length;
      await assert.rejects(reviewTrace(ctx, { traceId: r.id }), (e: unknown) => e instanceof ServiceError && e.status === 404);
      assert.equal(anthropic.requests.length, before0, 'the scripted reviewer received no request');
    } finally {
      await r.close();
    }
    // over HTTP: the delete lands right after the route's pin (read 1), or right after the review's own first read
    // (read 2), when the pictures are drawn next and only the check before the provider call is left to catch it
    const config = testConfig(reviewEnv());
    const deps = defaultDeps(config);
    const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
    const repo = new AfterGet(store);
    const app = await buildApp({ config, deps, repo, logger: false });
    try {
      const owner = (await app.inject({ method: 'GET', url: '/v1/status', headers: J })).json().auth.key_id as string;
      for (const at of [1, 2]) {
        repo.hook = null;
        const up = await app.inject({ method: 'POST', url: '/v1/traces?launch_m=1000&name=r.sor', headers: { authorization: J.authorization, 'content-type': 'application/octet-stream' }, payload: Buffer.from(BYTES) });
        const id = up.json().id as string;
        repo.gets = 0;
        repo.hook = (n, got) => {
          if (n === at && got === id) store.delete(owner, id);
        };
        const before1 = anthropic.requests.length;
        const res = await app.inject({ method: 'POST', url: `/v1/traces/${id}/review`, headers: J, payload: {} });
        assert.deepEqual([res.statusCode, res.json().error?.code], [404, 'trace_not_found'], `deleted after read ${at}`);
        assert.equal(anthropic.requests.length, before1, `deleted after read ${at}: nothing went to the AI service`);
      }
    } finally {
      await app.close();
      await deps.close?.();
    }
  });
});

describe('the trace changed while the answer was prepared', () => {
  async function appWith(env: Record<string, string>) {
    const config = testConfig(env);
    const deps = defaultDeps(config);
    const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
    const repo = new AfterGet(store);
    const app = await buildApp({ config, deps, repo, logger: false });
    const up = await app.inject({ method: 'POST', url: '/v1/traces?launch_m=1000&name=c.sor', headers: { authorization: J.authorization, 'content-type': 'application/octet-stream' }, payload: Buffer.from(BYTES) });
    const id = up.json().id as string;
    const owner = (await app.inject({ method: 'GET', url: '/v1/status', headers: J })).json().auth.key_id as string;
    return { app, deps, store, repo, id, owner, close: async () => { await app.close(); await deps.close?.(); } };
  }

  it('an ask: a length set right after its pin; the answer is at its own length, and the reply says the trace changed', async () => {
    const a = await appWith(agentEnv());
    try {
      const plain = (await a.app.inject({ method: 'POST', url: '/v1/ask', headers: J, payload: { trace_id: a.id, deterministic_only: true } })).json();
      assert.ok(!plain.warnings.some((w: string) => CHANGED.test(w)), 'nothing changed: no warning');
      // the ask reads twice before it answers: the 404 check, then its own takeExpected (the entry it pins)
      a.repo.gets = 0;
      a.repo.hook = (n, got) => {
        if (n === 2 && got === a.id) a.store.setExpected(a.owner, a.id, LONG);
      };
      const j = (await a.app.inject({ method: 'POST', url: '/v1/ask', headers: J, payload: { trace_id: a.id, deterministic_only: true } })).json();
      a.repo.hook = null;
      assert.equal(j.expected_length_m, null);
      assert.notEqual(j.outcome, 'break', 'answered at the length it was asked with (none)');
      assert.ok(j.warnings.some((w: string) => CHANGED.test(w)), JSON.stringify(j.warnings));
      // the next ask answers at the new length, with no warning
      const next = (await a.app.inject({ method: 'POST', url: '/v1/ask', headers: J, payload: { trace_id: a.id, deterministic_only: true } })).json();
      assert.deepEqual([next.expected_length_m, next.outcome], [LONG, 'break']);
      assert.ok(!next.warnings.some((w: string) => CHANGED.test(w)));
    } finally {
      await a.close();
    }
  });

  it('a review: a length set right after its pin; what it sends is the pinned entry at its length, and the reply says the trace changed', async () => {
    const a = await appWith(reviewEnv());
    try {
      const sent = () => JSON.stringify(anthropic.requests[anthropic.requests.length - 1].body);
      const ok0 = await a.app.inject({ method: 'POST', url: `/v1/traces/${a.id}/review`, headers: J, payload: {} });
      assert.equal(ok0.statusCode, 200, ok0.body);
      assert.equal(ok0.json().warnings, undefined);
      const atNone = sent();
      a.store.setExpected(a.owner, a.id, LONG);
      assert.equal((await a.app.inject({ method: 'POST', url: `/v1/traces/${a.id}/review`, headers: J, payload: {} })).statusCode, 200);
      const atLong = sent();
      assert.notEqual(atLong, atNone, 'the data sent depends on the length');
      a.store.setExpected(a.owner, a.id, null);
      // the review's first read is its pin: the PUT lands right after it
      a.repo.gets = 0;
      a.repo.hook = (n, got) => {
        if (n === 1 && got === a.id) a.store.setExpected(a.owner, a.id, LONG);
      };
      const res = await a.app.inject({ method: 'POST', url: `/v1/traces/${a.id}/review`, headers: J, payload: {} });
      a.repo.hook = null;
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(sent(), atNone, 'the review sent the pinned entry at its length (none), not the one set after its pin');
      assert.ok((res.json().warnings ?? []).some((w: string) => CHANGED.test(w)), res.body);
    } finally {
      await a.close();
    }
  });
});

describe('the model cannot choose the length', () => {
  it("find_fault and describe_event with the model's own expected_length_m are computed at the ask's length, and the trace says so", async () => {
    const r = await rig(agentEnv());
    try {
      // The ask has no length (its pinned entry has none); the model is told 8000 m and passes it on every call.
      const ctx: ServiceCtx = { ...r.base, pinned: await getStored(r.base, r.id) };
      assert.equal(ctx.pinned!.expectedM, undefined);
      const res = await runAgent(ctx, { traceId: r.id, note: 'where is it', expectedLengthM: LONG }, { model: 'mock-explorer', api: 'chat' });
      const calls = res.toolTrace.filter((t) => t.tool === 'find_fault' || t.tool === 'describe_event');
      assert.equal(calls.length, 2, res.toolTrace.map((t) => t.tool).join(','));
      for (const t of calls) {
        assert.match(t.args, /"expected_length_m":8000/, 'the trace keeps what the model sent');
        assert.equal(t.expected_length_used_m, null, 'and names the length actually used');
        assert.match(t.summary, /outcome /i);
        assert.ok(!/outcome break/i.test(t.summary), `${t.tool} was computed at the model's length: ${t.summary}`);
      }
      assert.notEqual(res.outcome, 'break');
      assert.equal(res.disagreement, false);
      // on MCP (no ask) the caller's argument is used, as before
      const { callTool } = await import('../src/tools/defs.js');
      const mcp = await callTool('find_fault', { trace_id: r.id, expected_length_m: LONG }, r.base, 'mcp');
      assert.ok(mcp.ok && mcp.output.data.outcome === 'break', `MCP honours its own argument: ${mcp.ok ? mcp.output.summary : mcp.error}`);
    } finally {
      await r.close();
    }
  });
});
