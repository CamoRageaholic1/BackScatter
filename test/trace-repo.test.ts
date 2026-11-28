/**
 * The trace store seam (src/trace-repo.ts): the contract every driver keeps, run here on the memory driver, and the
 * places where an `await` now sits between a check and the write that rests on it (the backbone plan, risk H1).
 *
 * The contract and the races are shared suites (test/suites/repo-contract.ts); the database driver runs the same ones in
 * test/pg-trace-repo.test.ts. Each interleaving test also runs here on SplitRepo, a deliberately broken driver that reads,
 * yields to the event loop, then writes (what a database driver without a transaction would do). The broken driver must
 * lose the update; that is what shows each test can see the race it guards against.
 * The golden check of the whole service before and after the seam is test/repo-goldens.ts (run by hand on two trees).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { principalFor } from '../src/principal.js';
import { TraceStore, type StoredTrace } from '../src/store.js';
import { MemoryTraceRepo, type MutateResult } from '../src/trace-repo.js';
import { analyzeBytes, getStored, makeAnalyzer, setEventLabel } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { addManualEvent, removeManualEvent } from '../src/tools/workbench.js';
import { memoryKit } from './repo-kits.js';
import { fakeDeps, fakeSor, testConfig } from './service-doubles.js';
import { contractSuite, raceSuite, rigger } from './suites/repo-contract.js';

const macrotask = () => new Promise<void>((r) => setImmediate(r));

/** Not a driver to use: its read-modify-writes are split across the event loop, as one without a row lock would be. */
class SplitRepo extends MemoryTraceRepo {
  override async mutate<T>(p: ReturnType<typeof principalFor>, id: string, fn: (current: StoredTrace) => MutateResult<T>): Promise<T | null> {
    const e = await this.get(p, id);
    if (!e) return null;
    const { write, result } = fn(e);
    await macrotask();
    if (write?.added !== undefined) this.store.setManual(p.ownerKey, id, write.added, write.labels);
    else if (write?.labels !== undefined) this.store.setLabels(p.ownerKey, id, write.labels);
    return result;
  }
  override async setExpected(p: ReturnType<typeof principalFor>, id: string, m: number | null) {
    const changed = this.store.setExpected(p.ownerKey, id, m);
    if (changed === null) return null;
    await macrotask();
    const e = await this.get(p, id);
    return e ? { changed, entry: e } : null;
  }
}

async function splitRig(): Promise<{ ctx: ServiceCtx; repo: SplitRepo; id: string }> {
  const deps = fakeDeps();
  const clock = { t: Date.UTC(2026, 10, 20, 12) };
  const store = new TraceStore({ ttlMs: 3600_000, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0, now: () => clock.t });
  const repo = new SplitRepo(store);
  const ctx: ServiceCtx = { config: testConfig(), repo, deps, principal: principalFor('test') };
  const { stored } = await analyzeBytes(ctx, fakeSor({ comment: 'seam' }), 'seam.sor');
  return { ctx, repo, id: stored.id };
}

const me = principalFor('test');

contractSuite(memoryKit);

describe('TraceRepo contract (memory driver only)', () => {
  const rig = rigger(memoryKit);
  it('the memory driver holds one organization: a principal of another is refused, not served from the same owners', async () => {
    const { repo, id } = await rig();
    await assert.rejects(repo.get(principalFor('test', { orgId: 'acme' }), id), /one organization/);
    await assert.rejects(repo.listRows(principalFor('test', { orgId: 'acme' }), 10), /one organization/);
  });
});

raceSuite(memoryKit);

describe('an await between a check and its write (risk H1): the broken driver loses each', () => {
  const title = (s: string) => `split: ${s} (the broken driver loses it)`;

  it(title('two label changes at the same time both land'), async () => {
    const { ctx, id } = await splitRig();
    await Promise.all([setEventLabel(ctx, id, 'sor-2', 'splice'), setEventLabel(ctx, id, 'eng-1', 'bend')]);
    const labels = (await getStored(ctx, id)).labels ?? {};
    assert.equal(Object.keys(labels).length, 1);
  });

  it(title('two hand-added events at the same time get two ids and both are kept'), async () => {
    const { ctx, id } = await splitRig();
    const [a, b] = await Promise.all([addManualEvent(ctx, id, 1250), addManualEvent(ctx, id, 1350)]);
    const added = (await getStored(ctx, id)).added ?? [];
    assert.equal(a.event.id, b.event.id, 'both numbered from the same read');
    assert.equal(added.length, 1);
  });

  it(title('removing a hand-added event while another label is set leaves no label on the removed event'), async () => {
    const { ctx, id } = await splitRig();
    const man = await addManualEvent(ctx, id, 1250);
    await setEventLabel(ctx, id, man.event.id, 'patch');
    await Promise.all([removeManualEvent(ctx, id, man.event.id), setEventLabel(ctx, id, 'sor-2', 'splice')]);
    const s = await getStored(ctx, id);
    assert.deepEqual(s.added ?? [], []);
    assert.equal(s.labels?.[man.event.id], 'patch', 'the label write, read before the removal, puts a label back on an event that is gone');
  });

  it(title("each expected length change returns its own length, not the other request's"), async () => {
    const { repo, id } = await splitRig();
    const [a, b] = await Promise.all([repo.setExpected(me, id, 1000), repo.setExpected(me, id, 2000)]);
    assert.deepEqual([a!.entry.expectedM, b!.entry.expectedM], [2000, 2000]);
  });
});
