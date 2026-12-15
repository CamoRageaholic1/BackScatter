/**
 * The TraceRepo contract (src/trace-repo.ts) and the check-then-write races of risk H1, as suites any driver runs: the
 * memory driver in test/trace-repo.test.ts, the database driver in test/pg-trace-repo.test.ts. The tests are the ones the
 * first slice wrote for the memory driver, unchanged but for how the store is opened (test/repo-kits.ts).
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { principalFor } from '../../src/principal.js';
import { analyzeBytes, getStored, makeAnalyzer, ServiceError, setEventLabel } from '../../src/tools/service.js';
import type { Deps, ServiceCtx } from '../../src/tools/types.js';
import type { TraceRepo } from '../../src/trace-repo.js';
import { addManualEvent, gradeTrace, removeManualEvent } from '../../src/tools/workbench.js';
import { fakeDeps, fakeSor, testConfig } from '../service-doubles.js';
import type { RepoKit } from '../repo-kits.js';

const macrotask = () => new Promise<void>((r) => setImmediate(r));

export interface Rig {
  ctx: ServiceCtx;
  repo: TraceRepo;
  clock: { t: number };
  id: string;
}

/** A store of this kit with one trace in it (the fake SOR double), on a clock the test moves. */
export function rigger(kit: RepoKit): (deps?: Deps, opts?: { ttlMs?: number }) => Promise<Rig> {
  const closers: Array<() => Promise<void>> = [];
  after(async () => {
    for (const c of closers) await c();
  });
  return async (deps = fakeDeps(), opts = {}) => {
    const config = testConfig();
    const clock = { t: Date.UTC(2026, 10, 20, 12) };
    const k = await kit.open({ analyze: makeAnalyzer(deps), ttlMs: opts.ttlMs ?? 3600_000, now: () => clock.t });
    closers.push(k.close);
    const ctx: ServiceCtx = { config, repo: k.repo, deps, principal: principalFor('test') };
    const { stored } = await analyzeBytes(ctx, fakeSor({ comment: 'seam' }), 'seam.sor');
    return { ctx, repo: k.repo, clock, id: stored.id };
  };
}

const me = principalFor('test');
const other = principalFor('someone-else');

export function contractSuite(kit: RepoKit): void {
  describe(`TraceRepo contract (${kit.name} driver)`, () => {
    const rig = rigger(kit);

    it('every read is a snapshot: changing it changes nothing stored, and a later write does not change it', async () => {
      const { repo, ctx, id } = await rig();
      const before = (await repo.get(me, id))!;
      before.labels = { 'sor-2': 'fault' };
      before.expectedM = 5;
      assert.equal((await repo.get(me, id))!.labels, undefined, 'changing a returned object does not reach the store');
      assert.equal((await repo.get(me, id))!.expectedM, undefined);
      const read = (await repo.get(me, id))!;
      await setEventLabel(ctx, id, 'sor-2', 'splice');
      await addManualEvent(ctx, id, 1250);
      assert.equal(read.labels, undefined, 'an earlier read does not see a later label');
      assert.equal(read.added, undefined, 'or a later hand-added event');
      const now = (await repo.get(me, id))!;
      assert.deepEqual(now.labels, { 'sor-2': 'splice' });
      now.labels!['sor-2'] = 'fault';
      now.added![0].flags.push('changed');
      const again = (await repo.get(me, id))!;
      assert.equal(again.labels!['sor-2'], 'splice', 'nested objects are copies too');
      assert.ok(!again.added![0].flags.includes('changed'));
    });

    it('the analysis a read shares with the store is frozen: a write through it throws and changes nothing', async () => {
      const { repo, id } = await rig();
      const r = (await repo.get(me, id))!;
      const type = r.trace.events[0].type;
      assert.throws(() => {
        (r.trace.events[0] as { type: string }).type = 'end';
      }, TypeError);
      assert.throws(() => r.trace.warnings.push('injected'), TypeError);
      assert.throws(() => {
        (r.sor.general as { cableId: string }).cableId = 'other';
      }, TypeError);
      assert.throws(() => {
        (r.trace as { endM: number }).endM = 1;
      }, TypeError);
      const back = (await repo.get(me, id))!;
      assert.equal(back.trace.events[0].type, type);
      assert.deepEqual(back.trace.warnings, r.trace.warnings);
      // Typed arrays cannot be frozen: the bytes and the samples are shared and read-only by rule (src/trace-repo.ts).
      assert.ok(!Object.isFrozen(back.bytes) && ArrayBuffer.isView(back.sor.data.samplesDb));
    });

    it('mutate writes nothing when its function throws, and the entry version stays the same', async () => {
      const { repo, id } = await rig();
      const rev = (await repo.get(me, id))!.rev;
      await assert.rejects(
        repo.mutate(me, id, () => {
          throw new ServiceError(400, 'invalid_label', 'no');
        }),
        (e: unknown) => e instanceof ServiceError && e.code === 'invalid_label',
      );
      const afterIt = (await repo.get(me, id))!;
      assert.equal(afterIt.labels, undefined);
      assert.equal(afterIt.rev, rev);
      assert.equal(await repo.mutate(me, id, () => ({ write: null, result: 'read only' })), 'read only');
      assert.equal((await repo.get(me, id))!.rev, rev, 'a mutate that writes nothing is not a change');
    });

    it('"absent" and "another owner\'s" are the same null on every method, and nothing of the owner\'s changes', async () => {
      const { repo, id } = await rig();
      const mine = JSON.stringify(await repo.get(me, id), (k, v) => (k === 'lastAccess' ? 0 : v));
      let called = false;
      for (const p of [other, me]) {
        const tid = p === me ? '0123456789abcdef' : id;
        assert.equal(await repo.get(p, tid), null);
        assert.equal(await repo.mutate(p, tid, () => ((called = true), { write: { labels: { 'sor-2': 'fault' } }, result: 1 })), null);
        assert.equal(await repo.setExpected(p, tid, 1000), null);
        assert.equal(await repo.recordGrade(p, tid, true, 1), false);
        assert.equal(await repo.delete(p, tid), false);
      }
      assert.equal(called, false, 'the function is never run on a trace the caller does not hold');
      assert.deepEqual(await repo.listRows(other, 100), []);
      assert.equal(await repo.heldBy(other), 0);
      assert.equal(JSON.stringify(await repo.get(me, id), (k, v) => (k === 'lastAccess' ? 0 : v)), mine);
    });

    it('deleteAll: every trace of the caller and nothing of another owner, the same file included', async () => {
      const { repo, ctx, id } = await rig();
      const two = (await analyzeBytes(ctx, fakeSor({ comment: 'two' }), 'two.sor')).stored.id;
      const theirs = { ...ctx, principal: other };
      assert.equal((await analyzeBytes(theirs, fakeSor({ comment: 'seam' }), 'theirs.sor')).stored.id, id, 'the same bytes, another owner');
      const own = (await analyzeBytes(theirs, fakeSor({ comment: 'their own' }), 'own.sor')).stored.id;
      assert.equal(await repo.heldBy(me), 2);
      assert.equal(await repo.deleteAll(me), 2);
      assert.deepEqual(await repo.listRows(me, 100), []);
      assert.equal(await repo.get(me, two), null);
      assert.equal(await repo.deleteAll(me), 0, 'nothing left: 0');
      assert.deepEqual((await repo.listRows(other, 100)).map((r) => r.id).sort(), [id, own].sort(), "another owner's traces stay");
      assert.ok((await getStored({ ...theirs }, id)).trace.events.length > 0, 'its copy of the same file still reads');
    });

    it('two uploads in the same millisecond list in one fixed order, call after call', async () => {
      const { repo, ctx } = await rig();
      await analyzeBytes(ctx, fakeSor({ comment: 'same-ms-a' }), 'a.sor');
      await analyzeBytes(ctx, fakeSor({ comment: 'same-ms-b' }), 'b.sor');
      const ids = (await repo.listRows(me, 100)).map((r) => r.id);
      assert.equal(ids.length, 3);
      assert.deepEqual([...ids].sort(), ids, 'same createdAt: by id');
      for (let i = 0; i < 3; i++) {
        await repo.get(me, ids[0]); // a read moves it in the LRU order; the list order does not follow
        assert.deepEqual((await repo.listRows(me, 100)).map((r) => r.id), ids);
      }
    });

    it('the expected length a person gave stays with the trace when the same file is stored again', async () => {
      const { repo, ctx, id } = await rig();
      assert.equal((await repo.setExpected(me, id, 1200))!.entry.expectedM, 1200);
      const again = await analyzeBytes(ctx, fakeSor({ comment: 'seam' }), 'seam.sor', { launchM: 900 });
      assert.equal(again.reused, false);
      assert.equal(again.stored.expectedM, 1200);
      assert.equal((await repo.listRows(me, 10)).find((r) => r.id === id)?.expected_length_m, 1200);
    });

    it('past the TTL a held read does not bring the trace back: every write answers "not there"', async () => {
      const { repo, ctx, clock, id } = await rig(fakeDeps(), { ttlMs: 60_000 });
      const g = await gradeTrace(ctx, id, {});
      clock.t += 61_000;
      assert.equal(await repo.recordGrade(me, id, g.grade.pass, g.stored.rev), false);
      assert.equal(await repo.mutate(me, id, () => ({ write: { labels: { 'sor-2': 'splice' } }, result: 1 })), null);
      assert.equal(await repo.setExpected(me, id, 1000), null);
      await assert.rejects(setEventLabel(ctx, id, 'sor-2', 'splice'), (e: unknown) => e instanceof ServiceError && e.status === 404);
      assert.equal(await repo.get(me, id), null);
      assert.deepEqual(await repo.listRows(me, 10), []);
    });
  });
}

/** The interleavings a driver must hold (the split driver in test/trace-repo.test.ts shows each can be lost). */
export function raceSuite(kit: RepoKit): void {
  describe(`an await between a check and its write (risk H1, ${kit.name} driver)`, () => {
    const rig = rigger(kit);
    const title = (s: string) => `${kit.name}: ${s}`;

    it(title('two label changes at the same time both land'), async () => {
      const { ctx, id } = await rig();
      await Promise.all([setEventLabel(ctx, id, 'sor-2', 'splice'), setEventLabel(ctx, id, 'eng-1', 'bend')]);
      const labels = (await getStored(ctx, id)).labels ?? {};
      assert.deepEqual(labels, { 'sor-2': 'splice', 'eng-1': 'bend' });
    });

    it(title('two hand-added events at the same time get two ids and both are kept'), async () => {
      const { ctx, id } = await rig();
      const [a, b] = await Promise.all([addManualEvent(ctx, id, 1250), addManualEvent(ctx, id, 1350)]);
      const added = (await getStored(ctx, id)).added ?? [];
      assert.notEqual(a.event.id, b.event.id);
      assert.deepEqual(added.map((r) => r.id).sort(), [a.event.id, b.event.id].sort());
    });

    it(title('removing a hand-added event while another label is set leaves no label on the removed event'), async () => {
      const { ctx, id } = await rig();
      const man = await addManualEvent(ctx, id, 1250);
      await setEventLabel(ctx, id, man.event.id, 'patch');
      await Promise.all([removeManualEvent(ctx, id, man.event.id), setEventLabel(ctx, id, 'sor-2', 'splice')]);
      const s = await getStored(ctx, id);
      assert.deepEqual(s.added ?? [], []);
      assert.deepEqual(s.labels, { 'sor-2': 'splice' });
    });

    it(title("each expected length change returns its own length, not the other request's"), async () => {
      const { repo, id } = await rig();
      const [a, b] = await Promise.all([repo.setExpected(me, id, 1000), repo.setExpected(me, id, 2000)]);
      assert.deepEqual([a!.entry.expectedM, b!.entry.expectedM], [1000, 2000]);
    });

    it('a grade computed before a label change is not recorded over it; one with nothing in between is', async () => {
      const { ctx, repo, id } = await rig();
      const stale = await gradeTrace(ctx, id, {});
      await setEventLabel(ctx, id, 'sor-2', 'splice'); // clears the recorded grade and makes a new version
      assert.equal(await repo.recordGrade(me, id, stale.grade.pass, stale.stored.rev), false);
      assert.equal((await repo.listRows(me, 10))[0].graded, null, 'the list does not show a pass computed without the label');
      const fresh = await gradeTrace(ctx, id, {});
      assert.equal(await repo.recordGrade(me, id, fresh.grade.pass, fresh.stored.rev), true);
      assert.deepEqual((await repo.listRows(me, 10))[0].graded, { pass: fresh.grade.pass });
      // the same for a hand-added event and an expected length set in between
      const g2 = await gradeTrace(ctx, id, {});
      await addManualEvent(ctx, id, 1250);
      assert.equal(await repo.recordGrade(me, id, g2.grade.pass, g2.stored.rev), false);
      const g3 = await gradeTrace(ctx, id, {});
      await repo.setExpected(me, id, 300);
      assert.equal(await repo.recordGrade(me, id, null, g3.stored.rev), false);
    });

    it('a label set while the upload of the same file is analyzed is seen when the replace is written (409, nothing changed)', async () => {
      const base = fakeDeps();
      let release: () => void = () => undefined;
      let gate: Promise<void> = Promise.resolve();
      const deps: Deps = {
        ...base,
        analyzeAsync: async (bytes, info) => {
          await gate;
          return makeAnalyzer(base)(bytes, { ...info, id: info.sha256.slice(0, 16) });
        },
      };
      const { ctx, id } = await rig(deps);
      gate = new Promise((r) => (release = r));
      // The fake analysis moves sor-2 with the launch, so a replace at launch 300 cannot keep a label on sor-2.
      const replace = analyzeBytes(ctx, fakeSor({ comment: 'seam' }), 'seam.sor', { launchM: 300 });
      await macrotask();
      await setEventLabel(ctx, id, 'sor-2', 'splice'); // while the analysis is still running
      release();
      await assert.rejects(replace, (e: unknown) => e instanceof ServiceError && e.status === 409 && e.code === 'labels_would_be_lost');
      const s = await getStored(ctx, id);
      assert.equal(s.launchM, undefined, 'the old analysis is still stored');
      assert.deepEqual(s.labels, { 'sor-2': 'splice' });
    });
  });
}
