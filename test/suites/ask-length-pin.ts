/**
 * One ask, one length (non-negotiable 1: the deterministic answer is the authority, and it is one answer at one length).
 * /v1/ask resolves its expected length once, from the entry its own length change returned, and every find_fault and
 * describe_event inside it (the model's tool calls, the deterministic reference, the rebuilt alternative) uses that entry
 * and that length, none included (ServiceCtx.pinned). A PUT /v1/traces/:id/expected-length landing while the ask runs
 * changes the next ask, not this one, and the reply names the length its answer was computed at.
 * Simulated plant only: 1 km launch, 3,200 m of fiber, a far end. At 8,000 m it reads as a break; at no length it does not.
 * A shared suite (test/repo-kits.ts): test/ask-length-pin.test.ts runs it on the memory driver, test/pg-trace-repo.test.ts
 * on the database driver. A change "from the side" that the memory store made at once is awaited before the next read.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { startMockModelServer, type MockServer } from '../../src/agent/mockServer.js';
import { runAgent } from '../../src/agent/loop.js';
import { buildApp } from '../../src/http/app.js';
import { simShot } from '../../src/multi/sim.js';
import { principalFor } from '../../src/principal.js';
import type { TraceRepo } from '../../src/trace-repo.js';
import { defaultDeps } from '../../src/tools/deps.js';
import { analyzeBytes, getStored, makeAnalyzer } from '../../src/tools/service.js';
import type { Deps, ServiceCtx } from '../../src/tools/types.js';
import { afterGet, jittered, type KitRepo, type RepoKit } from '../repo-kits.js';
import { KEY, testConfig } from '../service-doubles.js';

const LINK = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3200 }, { t: 'end', refl: -30 }] };
const BYTES = simShot(LINK, { lambda: 1550, seed: 15 }).bytes;
const LONG = 8000;
const J = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

/** The answer is the one for the length the reply names: a break at 8,000 m, never a break with no length. */
function consistent(r: { expected_length_m: number | null; outcome: string | null; headline: string }, run: number) {
  if (r.expected_length_m === null) {
    assert.notEqual(r.outcome, 'break', `run ${run}: the reply names no length but answers at one: ${r.headline}`);
    assert.ok(!/8,000/.test(r.headline), `run ${run}: ${r.headline}`);
  } else {
    assert.equal(r.expected_length_m, LONG);
    assert.equal(r.outcome, 'break', `run ${run}: the reply names ${LONG} m but answers without it: ${r.headline}`);
  }
}

export function askLengthPinSuite(kit: RepoKit): void {
  describe(`one ask, one length (${kit.name} driver)`, () => {
    let mock: MockServer;
    before(async () => {
      mock = await startMockModelServer({ apiKey: 'mock-key' });
    });
    after(async () => mock.close());
    const aiEnv = () => ({ AI_PROVIDER: 'bedrock_mantle', BEDROCK_API_KEY: 'mock-key', BEDROCK_MANTLE_BASE_URL: mock.url, BEDROCK_MODEL: 'mock-good', AGENT_ALLOW_NON_AWS: 'true', AGENT_RETRIES: '0', RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000', DEFAULT_UNITS: 'm' });
    const closers: KitRepo[] = [];
    after(async () => {
      for (const k of closers) await k.close();
    });
    const open = async (deps: Deps) => {
      const k = await kit.open({ analyze: makeAnalyzer(deps), ...(deps.analyzeAsync ? { analyzeAsync: deps.analyzeAsync } : {}), ttlMs: 3600_000 });
      closers.push(k);
      return k;
    };

    async function appOver(deps: Deps, repo?: TraceRepo): Promise<{ app: FastifyInstance; id: string }> {
      const app = await buildApp({ config: testConfig(aiEnv()), deps, ...(repo ? { repo } : {}), logger: false });
      const r = await app.inject({ method: 'POST', url: '/v1/traces?launch_m=1000&name=pin.sor', headers: { authorization: J.authorization, 'content-type': 'application/octet-stream' }, payload: Buffer.from(BYTES) });
      assert.equal(r.statusCode, 201, r.body);
      return { app, id: r.json().id };
    }
    const put = (app: FastifyInstance, id: string, m: number | null) => app.inject({ method: 'PUT', url: `/v1/traces/${id}/expected-length`, headers: J, payload: { expected_length_m: m } });

    it(`a full ask (model and reference) with no length racing a PUT, on the plain ${kit.name} driver`, async () => {
      const deps = defaultDeps(testConfig(aiEnv()));
      // The memory driver as the app builds it by default; any other driver as it is, with no latency added.
      const { app, id } = await appOver(deps, kit.name === 'memory' ? undefined : (await open(deps)).repo);
      try {
        for (let i = 0; i < 12; i++) {
          assert.equal((await put(app, id, null)).statusCode, 200);
          const asked = app.inject({ method: 'POST', url: '/v1/ask', headers: J, payload: { trace_id: id, note: 'where is the fault' } });
          // lands while the ask is in the model loop: the reference runs after it
          await new Promise((r) => setTimeout(r, 2));
          assert.equal((await put(app, id, LONG)).statusCode, 200);
          const r = await asked;
          assert.equal(r.statusCode, 200, r.body);
          const j = r.json();
          assert.equal(j.expected_length_m, null, `run ${i}: the ask began with no length`);
          consistent(j, i);
          assert.equal(j.disagreement, false, `run ${i}: a disagreement that came only from the length changing`);
          assert.equal(j.fallback, false);
        }
      } finally {
        await app.close();
        await deps.close?.();
      }
    });

    it('deterministic_only racing a PUT, on a driver whose calls take a round trip', async () => {
      const deps = defaultDeps(testConfig(aiEnv()));
      let s = 11 >>> 0;
      const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
      const { app, id } = await appOver(deps, jittered((await open(deps)).repo, rnd));
      try {
        const named = new Set<number | null>();
        for (let i = 0; i < 120; i++) {
          await put(app, id, null);
          const [a] = await Promise.all([app.inject({ method: 'POST', url: '/v1/ask', headers: J, payload: { trace_id: id, deterministic_only: true } }), put(app, id, LONG)]);
          const j = a.json();
          named.add(j.expected_length_m);
          consistent(j, i);
        }
        assert.ok(named.has(null), 'some asks ran before the PUT');
      } finally {
        await app.close();
        await deps.close?.();
      }
    });

    it("the model's tool calls and the reference use the ask's length when it changes mid-loop; without the pin they would not", async () => {
      const config = testConfig(aiEnv());
      const deps = defaultDeps(config);
      const repo = afterGet((await open(deps)).repo);
      const base: ServiceCtx = { config, repo, deps, principal: principalFor('pin') };
      try {
        const { stored } = await analyzeBytes(base, BYTES, 'pin.sor', { launchM: 1000 });
        const run = async (pinned: boolean) => {
          await base.repo.setExpected(base.principal, stored.id, null);
          const ctx: ServiceCtx = pinned ? { ...base, pinned: await getStored(base, stored.id) } : base;
          let changed = false;
          const r = await runAgent(ctx, { traceId: stored.id, note: 'where is it' }, {
            model: 'mock-explorer',
            api: 'chat',
            // after the model's first tool call (analyze_trace): its find_fault, its describe_event and the reference come after
            onEvent: (e) => {
              if (e.type === 'tool' && !changed) {
                changed = true;
                repo.barrier = base.repo.setExpected(base.principal, stored.id, LONG);
              }
            },
          });
          assert.ok(changed);
          return r;
        };
        const pinned = await run(true);
        const calls = pinned.toolTrace.filter((t) => t.tool === 'find_fault' || t.tool === 'describe_event');
        assert.ok(calls.length >= 2, pinned.toolTrace.map((t) => t.tool).join(','));
        for (const t of calls) assert.ok(!/8,000/.test(t.summary ?? ''), `${t.tool} answered at the length set mid-ask: ${t.summary}`);
        assert.notEqual(pinned.outcome, 'break');
        assert.equal(pinned.disagreement, false);
        assert.equal(pinned.fallback, false);
        // the control: the same ask without the pin reads the length set mid-loop
        const loose = await run(false);
        assert.equal(loose.outcome, 'break', 'without the pin the reference answers at the length set mid-ask');
      } finally {
        await repo.close();
        await deps.close?.();
      }
    });
  });
}
