/**
 * Two requests at once over HTTP, on a trace store whose every call is atomic but takes a round trip first (0 to 3 turns
 * of the event loop, from a seeded generator): what a database driver with one transaction per call looks like. The
 * memory driver never yields inside a call, so it cannot show these races; this one can.
 *
 * The grade route and the cable batch set the expected length and record the latest grade. Each must grade the entry its
 * own length change returned and record against that entry's version: then every answer is graded at the length its
 * request sent, and the list never shows a grade computed at a length that is no longer the kept one. PUT
 * /v1/traces/:id/expected-length must answer with the length its own change left, and every reply that names the length
 * it used (grade, cable, the fiber files' x-expected-length-m) must name the one it was computed at, never a later read.
 * Simulated plant only (src/multi/sim.ts).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/http/app.js';
import { simShot } from '../src/multi/sim.js';
import { TraceStore } from '../src/store.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { defaultDeps } from '../src/tools/deps.js';
import { makeAnalyzer } from '../src/tools/service.js';
import type { Deps } from '../src/tools/types.js';
import { KEY, testConfig } from './service-doubles.js';

/** A small seeded generator (mulberry32), so a failure replays the same interleavings. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const METHODS = ['reuse', 'put', 'putAnalyzed', 'get', 'mutate', 'setExpected', 'recordGrade', 'listRows', 'delete', 'heldBy', 'stats'] as const;

/** Every method as the memory driver does it (atomic), after 0 to 3 turns of the event loop. */
function latencyRepo(store: TraceStore, rnd: () => number): MemoryTraceRepo {
  const repo = new MemoryTraceRepo(store);
  const turn = () => new Promise<void>((r) => setImmediate(r));
  for (const m of METHODS) {
    const orig = (MemoryTraceRepo.prototype as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[m];
    (repo as unknown as Record<string, unknown>)[m] = async (...a: unknown[]) => {
      for (let k = Math.floor(rnd() * 4); k > 0; k--) await turn();
      return orig.apply(repo, a);
    };
  }
  return repo;
}

const J = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
// 1 km launch cable, 3,200 m of fiber, a far end: it reaches 3,200 m (a Pass there) and not 8,000 m (no Pass there).
const LINK = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 3200 }, { t: 'end', refl: -30 }] };
const SHORT = 3200;
const LONG = 8000;

describe('grades recorded under round-trip latency (two requests at once)', () => {
  let app: FastifyInstance;
  let deps: Deps;
  const ids: string[] = [];
  const outcome = (g: { pass: boolean; notGraded?: boolean }) => (g.notGraded ? 'not graded' : g.pass ? 'pass' : 'fail');
  const alone: Record<number, string> = {};
  /** The events CSV exported alone at each length, and at none: the raced exports must equal the one their header names. */
  const csvAt: Record<string, string> = {};

  before(async () => {
    const config = testConfig({ RATE_LIMIT_BURST: '100000', RATE_LIMIT_PER_MIN: '100000' });
    deps = defaultDeps(config);
    const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
    app = await buildApp({ config, deps, repo: latencyRepo(store, seeded(20261128)), logger: false });
    for (const seed of [15, 16]) {
      const r = await app.inject({ method: 'POST', url: `/v1/traces?launch_m=1000&name=f${seed}.sor`, headers: { authorization: J.authorization, 'content-type': 'application/octet-stream' }, payload: Buffer.from(simShot(LINK, { lambda: 1550, seed }).bytes) });
      assert.equal(r.statusCode, 201, r.body);
      ids.push(r.json().id);
    }
    for (const m of [SHORT, LONG]) alone[m] = outcome((await grade(ids[0], m)).grade);
    for (const m of [SHORT, LONG]) csvAt[String(m)] = (await csv(`?expected_length_m=${m}`)).body;
    assert.equal((await put(null)).expected_length_m, null);
    csvAt.none = (await csv('')).body;
    assert.notEqual(csvAt[String(SHORT)], csvAt[String(LONG)], 'the file differs by length, so a mixed one would show');
    assert.equal(alone[SHORT], 'pass', 'the fiber passes at its own length');
    assert.notEqual(alone[LONG], 'pass', 'and does not at a length it does not reach');
  });
  after(async () => {
    await app.close();
    await deps.close?.();
  });

  async function grade(id: string, m?: number) {
    const r = await app.inject({ method: 'POST', url: `/v1/traces/${id}/grade`, headers: J, payload: m === undefined ? {} : { expected_length_m: m } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { grade: { pass: boolean; notGraded?: boolean }; expected_length_m: number | null };
  }
  async function cable(m?: number) {
    const r = await app.inject({ method: 'POST', url: '/v1/cable', headers: J, payload: m === undefined ? { trace_ids: ids } : { trace_ids: ids, expected_length_m: m } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { grades: Record<string, { pass: boolean; notGraded?: boolean; expected_length_m: number | null }> };
  }
  async function put(m: number | null, id = ids[0]) {
    const r = await app.inject({ method: 'PUT', url: `/v1/traces/${id}/expected-length`, headers: J, payload: { expected_length_m: m } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { trace_id: string; expected_length_m: number | null };
  }
  async function csv(query: string) {
    const r = await app.inject({ method: 'GET', url: `/v1/traces/${ids[0]}/events.csv${query}`, headers: { authorization: J.authorization } });
    assert.equal(r.statusCode, 200, r.body);
    return { body: r.body, length: String(r.headers['x-expected-length-m']) };
  }
  /** What the list shows for a trace, against what a grade at its kept length says. */
  async function listedAgainstKept(id: string): Promise<{ kept: number; listed: string | null }> {
    const kept = (await app.inject({ method: 'GET', url: `/v1/traces/${id}`, headers: J })).json().expected_length_m as number;
    const row = (await app.inject({ method: 'GET', url: '/v1/traces', headers: J })).json().traces.find((t: { id: string }) => t.id === id);
    return { kept, listed: row.graded ? (row.graded.pass ? 'pass' : 'fail') : null };
  }

  it('POST /v1/traces/:id/grade: every answer is graded at its own length, and the list never shows a stale grade', async () => {
    for (let i = 0; i < 60; i++) {
      const [a, b] = i % 2 ? [SHORT, LONG] : [LONG, SHORT];
      const [ra, rb] = await Promise.all([grade(ids[0], a), grade(ids[0], b)]);
      assert.equal(outcome(ra.grade), alone[a], `run ${i}: the request that sent ${a} m was graded at another length`);
      assert.equal(outcome(rb.grade), alone[b], `run ${i}: the request that sent ${b} m was graded at another length`);
      assert.deepEqual([ra.expected_length_m, rb.expected_length_m], [a, b], `run ${i}: each reply names the length it sent`);
      const { kept, listed } = await listedAgainstKept(ids[0]);
      if (listed !== null) assert.equal(listed, alone[kept], `run ${i}: the list shows ${listed} while the kept length is ${kept} m (${alone[kept]} there)`);
    }
  });

  it('POST /v1/cable: the same for every fiber of two batches at once, and against a grade of one fiber', async () => {
    for (let i = 0; i < 30; i++) {
      const [a, b] = i % 2 ? [SHORT, LONG] : [LONG, SHORT];
      const [ca, cb, g] = await Promise.all([cable(a), cable(b), grade(ids[1], i % 3 ? a : b)]);
      for (const id of ids) {
        assert.equal(outcome(ca.grades[id]), alone[a], `run ${i}: fiber ${id} in the ${a} m batch`);
        assert.equal(outcome(cb.grades[id]), alone[b], `run ${i}: fiber ${id} in the ${b} m batch`);
        assert.deepEqual([ca.grades[id].expected_length_m, cb.grades[id].expected_length_m], [a, b], `run ${i}: fiber ${id}: each batch names its own length`);
      }
      assert.equal(outcome(g.grade), alone[i % 3 ? a : b]);
      for (const id of ids) {
        const { kept, listed } = await listedAgainstKept(id);
        if (listed !== null) assert.equal(listed, alone[kept], `run ${i}: fiber ${id} lists ${listed} at a kept ${kept} m`);
      }
    }
  });

  it('PUT /v1/traces/:id/expected-length: two at once each answer the length they set; the kept one is one of them', async () => {
    for (let i = 0; i < 40; i++) {
      const [a, b] = i % 2 ? [SHORT, LONG] : [LONG, SHORT];
      const [pa, pb] = await Promise.all([put(a), put(b)]);
      assert.deepEqual([pa.expected_length_m, pb.expected_length_m], [a, b], `run ${i}: a reply named the other request's length`);
      assert.ok([a, b].includes((await app.inject({ method: 'GET', url: `/v1/traces/${ids[0]}`, headers: J })).json().expected_length_m));
    }
  });

  it('a PUT racing a grade with no length: the grade names the length it was graded at, and the list agrees with the kept one', async () => {
    for (let i = 0; i < 40; i++) {
      const m = i % 2 ? SHORT : LONG;
      await put(i % 2 ? LONG : SHORT);
      const [p, g] = await Promise.all([put(m), grade(ids[0])]);
      assert.equal(p.expected_length_m, m);
      assert.ok(g.expected_length_m === SHORT || g.expected_length_m === LONG, `run ${i}: graded at ${g.expected_length_m}`);
      assert.equal(outcome(g.grade), alone[g.expected_length_m!], `run ${i}: the reply says ${g.expected_length_m} m but the grade is from another length`);
      const { kept, listed } = await listedAgainstKept(ids[0]);
      assert.equal(kept, m, 'the PUT is the last change');
      if (listed !== null) assert.equal(listed, alone[kept], `run ${i}: the list shows ${listed} at a kept ${kept} m`);
    }
  });

  it('a PUT racing a cable batch with no length: each fiber names the length it was graded at, and the lists agree', async () => {
    for (let i = 0; i < 30; i++) {
      const m = i % 2 ? SHORT : LONG;
      for (const id of ids) await put(i % 2 ? LONG : SHORT, id);
      const [, , c] = await Promise.all([put(m, ids[0]), put(m, ids[1]), cable()]);
      for (const id of ids) {
        const g = c.grades[id];
        assert.equal(outcome(g), alone[g.expected_length_m!], `run ${i}: fiber ${id} says ${g.expected_length_m} m but its grade is from another length`);
        const { kept, listed } = await listedAgainstKept(id);
        assert.equal(kept, m);
        if (listed !== null) assert.equal(listed, alone[kept], `run ${i}: fiber ${id} lists ${listed} at a kept ${kept} m`);
      }
    }
  });

  it('the fiber files: an export racing a PUT is the file for the length its x-expected-length-m header names', async () => {
    for (let i = 0; i < 30; i++) {
      const m = i % 3 === 0 ? null : i % 3 === 1 ? SHORT : LONG;
      await put(i % 2 ? LONG : SHORT);
      const [p, f] = await Promise.all([put(m), csv('')]);
      assert.equal(p.expected_length_m, m);
      assert.ok(f.length in csvAt, `run ${i}: header ${f.length}`);
      assert.equal(f.body, csvAt[f.length], `run ${i}: the file is not the one for the ${f.length} it names`);
    }
  });
});
