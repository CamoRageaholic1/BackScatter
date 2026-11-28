/**
 * The trace store keeps what a person did: labels and hand-added events survive storing the same file again,
 * saved traces are written atomically, a damaged metadata file is not read as "expired", and one owner cannot
 * push another owner's traces out of the global cap.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { principalFor } from '../src/principal.js';
import { TraceStore } from '../src/store.js';
import { MemoryTraceRepo } from '../src/trace-repo.js';
import { analyzeBytes, getStored, makeAnalyzer, ServiceError, setEventLabel } from '../src/tools/service.js';
import { findFault } from '../src/tools/finding.js';
import { defaultDeps } from '../src/tools/deps.js';
import { simShot } from '../src/multi/sim.js';
import { addManualEvent } from '../src/tools/workbench.js';
import { callTool } from '../src/tools/defs.js';
import type { Deps, ServiceCtx } from '../src/tools/types.js';
import { fakeAnalyzeTrace, fakeDeps, fakeSor, testConfig, testCtx } from './service-doubles.js';

const roleOf = (t: { events: Array<{ id: string; role?: string }> }, id: string) => t.events.find((e) => e.id === id)?.role;

/**
 * Events stay where the file puts them, as the real engine's do; only the launch the analysis reports follows launch_m.
 * With `dropEng1At300`, launch_m=300 no longer finds the engine's eng-1 event.
 */
function stableDeps(dropEng1At300 = false): Deps {
  const d = fakeDeps();
  return {
    ...d,
    analyzeTrace: (sor, o) => {
      let t = fakeAnalyzeTrace(sor, { ...o, launchM: undefined });
      if (o?.launchM !== undefined) t = { ...t, launch: { detected: o.launchM > 0, xM: o.launchM > 0 ? o.launchM : null, note: 'given' } };
      if (dropEng1At300 && o?.launchM === 300) t = { ...t, events: t.events.filter((e) => e.id !== 'eng-1'), engineEvents: [] };
      return t;
    },
  };
}

function ctxWith(deps: Deps) {
  const ctx = testCtx({}, deps);
  ctx.repo = new MemoryTraceRepo(new TraceStore({ ttlMs: 1e9, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 }));
  return ctx;
}

describe('storing the same file again keeps labels and hand-added events', () => {
  it('another launch_m: valid labels and hand-added events come along (this failed before the fix)', async () => {
    const ctx = ctxWith(stableDeps());
    const bytes = fakeSor({ comment: 'keep' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    await setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');
    const man = await addManualEvent(ctx, first.stored.id, 500);
    await setEventLabel(ctx, first.stored.id, man.event.id, 'patch');

    const again = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300 });
    assert.equal(again.reused, false);
    assert.equal(again.stored.launchM, 300, 'the file was analyzed again with the new launch');
    assert.equal(roleOf(again.stored.trace, 'sor-2'), 'splice');
    assert.equal(roleOf(again.stored.trace, 'eng-1'), 'bend');
    assert.equal(roleOf(again.stored.trace, man.event.id), 'patch');
    assert.deepEqual(again.carried?.events_kept, [man.event.id]);
    assert.equal(again.carried?.labels_dropped.length, 0);
    assert.equal(again.carried?.labels_kept.length, 3);
    // and the store holds them, not just this answer
    const held = await getStored(ctx, first.stored.id);
    assert.equal(roleOf(held.trace, 'sor-2'), 'splice');
    assert.equal(held.added?.length, 1);
    await ctx.repo.close();
  });

  it('a label the new analysis cannot hold is refused by default, and nothing changes', async () => {
    const ctx = ctxWith(stableDeps(true));
    const bytes = fakeSor({ comment: 'drop' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    await setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');

    await assert.rejects(
      analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300 }),
      (e: unknown) => e instanceof ServiceError && e.status === 409 && e.code === 'labels_would_be_lost' && /eng-1/.test(e.message) && !/sor-2/.test(e.message),
    );
    const after = await getStored(ctx, first.stored.id);
    assert.equal(after.launchM, undefined, 'the old analysis is still stored');
    assert.equal(roleOf(after.trace, 'sor-2'), 'splice');
    assert.equal(roleOf(after.trace, 'eng-1'), 'bend');
    await ctx.repo.close();
  });

  it('the MCP analyze_trace tool cannot remove a label, and a replace that loses nothing keeps them all', async () => {
    const ctx = ctxWith(stableDeps(true));
    const bytes = fakeSor({ comment: 'mcp' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    await setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');
    const b64 = Buffer.from(bytes).toString('base64');

    const refused = await callTool('analyze_trace', { sor_base64: b64, launch_m: 300 }, ctx, 'mcp');
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, 'labels_would_be_lost');
    assert.equal(roleOf((await getStored(ctx, first.stored.id)).trace, 'eng-1'), 'bend');

    const ok = await callTool('analyze_trace', { sor_base64: b64, launch_m: 400 }, ctx, 'mcp');
    assert.equal(ok.ok, true);
    const held = await getStored(ctx, first.stored.id);
    assert.equal(held.launchM, 400);
    assert.equal(roleOf(held.trace, 'sor-2'), 'splice');
    assert.equal(roleOf(held.trace, 'eng-1'), 'bend');
    await ctx.repo.close();
  });

  it("with allowLabelLoss (a person's own upload) the rest is kept and the dropped label is reported", async () => {
    const ctx = ctxWith(stableDeps(true));
    const bytes = fakeSor({ comment: 'allow' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    await setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');

    const again = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300, allowLabelLoss: true });
    assert.deepEqual(again.carried?.labels_kept, [{ event_id: 'sor-2', role: 'splice' }]);
    assert.equal(again.carried?.labels_dropped.length, 1);
    assert.equal(again.carried?.labels_dropped[0].event_id, 'eng-1');
    assert.equal(again.carried?.labels_dropped[0].role, 'bend');
    assert.match(again.carried!.labels_dropped[0].reason, /no event eng-1/i);
    assert.ok(again.stored.trace.warnings.some((w) => /could not be kept/.test(w) && /eng-1/.test(w)), 'said in the returned trace');
    assert.equal(roleOf(again.stored.trace, 'sor-2'), 'splice');
    assert.ok(!(await getStored(ctx, first.stored.id)).labels?.['eng-1'], 'the stored labels no longer hold it');
    await ctx.repo.close();
  });

  it('a launch label that does not match the launch length given cannot be kept; one that matches is', async () => {
    const ctx = ctxWith(stableDeps());
    const bytes = fakeSor({ comment: 'launch' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-1', 'launch'); // at 1000 m
    await assert.rejects(analyzeBytes(ctx, bytes, 'a.sor', { launchM: 1200 }), (e: unknown) => e instanceof ServiceError && e.code === 'labels_would_be_lost' && /sor-1/.test(e.message));
    assert.equal((await getStored(ctx, first.stored.id)).launchM, undefined, 'nothing changed');
    const near = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 1005 });
    assert.equal(near.carried?.labels_dropped.length, 0, 'within a pulse width of the labeled event');
    assert.equal(roleOf(near.stored.trace, 'sor-1'), 'launch');
    const far = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 1200, allowLabelLoss: true });
    assert.deepEqual(far.carried?.labels_dropped.map((d) => [d.event_id, d.role]), [['sor-1', 'launch']]);
    assert.match(far.carried!.labels_dropped[0].reason, /launch length given/);
    await ctx.repo.close();
  });

  it('a far end or fault label that falls inside the new launch cable cannot be kept', async () => {
    const ctx = ctxWith(stableDeps());
    const bytes = fakeSor({ comment: 'inside' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    await setEventLabel(ctx, first.stored.id, 'sor-1', 'launch');
    await setEventLabel(ctx, first.stored.id, 'sor-3', 'end'); // 1400 m
    // launch_m 1500: the launch label (1000 m) no longer matches, and the far end (1400 m) is inside the launch cable
    const again = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 1500, allowLabelLoss: true });
    assert.deepEqual(again.carried!.labels_dropped.map((d) => d.event_id), ['sor-1', 'sor-3']);
    assert.match(again.carried!.labels_dropped[1].reason, /inside the launch cable/);
    assert.equal(roleOf(again.stored.trace, 'sor-2'), 'splice');
    await ctx.repo.close();
  });

  it('an id that now names a different place is not kept (the double moves sor-2 with the launch)', async () => {
    const ctx = testCtx(); // the plain double: its sor-2 sits 150 m past whatever launch is given
    const bytes = fakeSor({ comment: 'moved' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    await setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    await assert.rejects(analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300 }), (e: unknown) => e instanceof ServiceError && e.code === 'labels_would_be_lost' && /sor-2/.test(e.message));
    const again = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300, allowLabelLoss: true });
    assert.equal(again.carried!.labels_kept.length, 0);
    assert.match(again.carried!.labels_dropped[0].reason, /different place/);
    assert.equal(roleOf(again.stored.trace, 'sor-2'), undefined);
    await ctx.repo.close();
  });
});

describe('storing the same file again, with the real engine', () => {
  // Fiber 1000 m, a connector, 2000 m more, a 0.9 dB splice at 3000 m, 2000 m more, the far end.
  const link = { elements: [
    { t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 },
    { t: 'fiber', len: 2000 }, { t: 'splice', loss: 0.9 },
    { t: 'fiber', len: 2000 }, { t: 'end', refl: -14.7 },
  ] };

  async function withReal<T>(fn: (ctx: ServiceCtx, bytes: Uint8Array) => Promise<T>): Promise<T> {
    const config = testConfig();
    const deps = defaultDeps(config);
    const store = new TraceStore({ ttlMs: 1e9, maxEntries: 100, maxBytes: 1 << 29, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
    try {
      return await fn({ config, repo: new MemoryTraceRepo(store), deps, principal: principalFor('test') }, new Uint8Array(simShot(link, { lambda: 1550, seed: 5 }).bytes));
    } finally {
      store.close();
      await deps.close?.();
    }
  }
  const faultId = async (ctx: ServiceCtx, id: string) => (await findFault(ctx, { traceId: id })).point.event.id;

  it('a fault label that the MCP launch_m would put inside the launch cable is refused, and find_fault keeps its answer', async () => {
    await withReal(async (ctx, bytes) => {
      const first = await analyzeBytes(ctx, bytes, 'sim.sor');
      const at3000 = first.stored.trace.events.find((e) => Math.abs(e.xM - 3000) <= 30)!;
      assert.ok(at3000, 'the splice is in the event table');
      await setEventLabel(ctx, first.stored.id, at3000.id, 'fault');
      assert.equal(await faultId(ctx, first.stored.id), at3000.id);

      const r = await callTool('analyze_trace', { sor_base64: Buffer.from(bytes).toString('base64'), launch_m: 4500 }, ctx, 'mcp');
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.code, 'labels_would_be_lost');
      assert.equal((await getStored(ctx, first.stored.id)).launchM, undefined, 'the stored trace is as it was');
      assert.equal(await faultId(ctx, first.stored.id), at3000.id, 'the answer still rests on the label');

      // A person's own upload may replace it; the label is then reported as dropped, not shown as kept.
      const again = await analyzeBytes(ctx, bytes, 'sim.sor', { launchM: 4500, allowLabelLoss: true });
      assert.deepEqual(again.carried!.labels_dropped.map((d) => d.event_id), [at3000.id]);
      assert.match(again.carried!.labels_dropped[0].reason, /inside the launch cable/);
      assert.equal(again.carried!.labels_kept.length, 0);
      // and setting it by hand on that analysis is refused the same way
      await assert.rejects(async () => await setEventLabel(ctx, first.stored.id, at3000.id, 'fault'), (e: unknown) => e instanceof ServiceError && e.code === 'invalid_label' && /inside the launch cable/.test(e.message));
    });
  });

  it('a launch_m that leaves the labeled events where they are keeps the labels', async () => {
    await withReal(async (ctx, bytes) => {
      const first = await analyzeBytes(ctx, bytes, 'sim.sor');
      const at3000 = first.stored.trace.events.find((e) => Math.abs(e.xM - 3000) <= 30)!;
      await setEventLabel(ctx, first.stored.id, at3000.id, 'splice');
      const again = await analyzeBytes(ctx, bytes, 'sim.sor', { launchM: 1500 });
      assert.equal(again.carried?.labels_dropped.length, 0);
      assert.equal(roleOf(again.stored.trace, at3000.id), 'splice');
    });
  });
});


describe('persisted traces are written atomically', () => {
  const mk = (dir: string, ttlMs = 1e9) => new TraceStore({ ttlMs, maxEntries: 100, maxBytes: 1 << 30, analyze: makeAnalyzer(fakeDeps()), persistDir: dir, sweepIntervalMs: 0 });

  it('leaves no temporary file behind, and both files are 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-atomic-'));
    try {
      const s = mk(dir);
      const e = s.put('k', fakeSor({ comment: 'atomic' }), 'a.sor');
      s.setLabels('k', e.id, { 'sor-2': 'splice' });
      const files = readdirSync(join(dir, 'k'));
      assert.deepEqual([...files].sort(), [`${e.id}.json`, `${e.id}.sor`]);
      for (const f of files) assert.equal(statSync(join(dir, 'k', f)).mode & 0o777, 0o600);
      assert.deepEqual(new Uint8Array(readFileSync(join(dir, 'k', `${e.id}.sor`))), e.bytes);
      assert.equal(JSON.parse(readFileSync(join(dir, 'k', `${e.id}.json`), 'utf8')).labels['sor-2'], 'splice');
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a truncated metadata file is not read as expired: sweep leaves the trace bytes and warns once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-atomic-'));
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => void warnings.push(a.join(' '));
    try {
      const s = mk(dir);
      const e = s.put('k', fakeSor({ comment: 'trunc' }), 'a.sor');
      s.setLabels('k', e.id, { 'sor-2': 'splice' });
      const meta = join(dir, 'k', `${e.id}.json`);
      truncateSync(meta, Math.floor(statSync(meta).size / 2));
      const fresh = mk(dir); // a restart: nothing in memory
      fresh.sweep();
      fresh.sweep();
      assert.ok(existsSync(join(dir, 'k', `${e.id}.sor`)), 'trace bytes are still there');
      assert.ok(existsSync(meta), 'and so is the damaged metadata');
      assert.equal(fresh.get('k', e.id), null, 'it cannot be loaded without its metadata');
      assert.ok(existsSync(join(dir, 'k', `${e.id}.sor`)), 'a failed load does not delete it either');
      assert.equal(warnings.filter((w) => w.includes(e.id)).length, 1, 'one warning for the file, not one per sweep');
      assert.ok(!warnings.some((w) => /Unexpected|JSON|position/i.test(w)), 'the warning never quotes the parser or the file');
      s.close();
      fresh.close();
    } finally {
      console.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a damaged metadata file goes one TTL after it was last written, not before', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-atomic-'));
    const warn = console.warn;
    console.warn = () => {};
    try {
      const s = mk(dir, 60_000);
      const e = s.put('k', fakeSor({ comment: 'old' }), 'a.sor');
      const meta = join(dir, 'k', `${e.id}.json`);
      writeFileSync(meta, '{"id":"');
      const fresh = mk(dir, 60_000);
      fresh.sweep();
      assert.ok(existsSync(join(dir, 'k', `${e.id}.sor`)), 'still inside its TTL');
      const old = new Date(Date.now() - 120_000);
      utimesSync(meta, old, old);
      fresh.sweep();
      assert.ok(!existsSync(join(dir, 'k', `${e.id}.sor`)) && !existsSync(meta), 'past its TTL it is removed');
      s.close();
      fresh.close();
    } finally {
      console.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an unfinished write's temporary file is cleaned up once it is old, and never listed as a trace", () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-atomic-'));
    try {
      const s = mk(dir);
      const e = s.put('k', fakeSor({ comment: 'tmp' }), 'a.sor');
      const tmp = join(dir, 'k', `${e.id}.json.0123456789abcdef.tmp`);
      writeFileSync(tmp, '{"half');
      s.sweep();
      assert.ok(existsSync(tmp), 'a fresh temporary file may be a write in progress');
      assert.equal(s.listRows('k').length, 1);
      const old = new Date(Date.now() - 3600_000);
      utimesSync(tmp, old, old);
      s.sweep();
      assert.ok(!existsSync(tmp));
      assert.ok(existsSync(join(dir, 'k', `${e.id}.sor`)));
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the global cap takes from the owner holding the most traces', () => {
  const mk = (maxEntries: number) => new TraceStore({ ttlMs: 1e9, maxEntries, maxBytes: 1 << 30, analyze: makeAnalyzer(fakeDeps()), sweepIntervalMs: 0 });

  it("a busy owner pushes out their own traces before another owner's (this failed before the fix)", () => {
    const s = mk(6);
    const bob = s.put('bob', fakeSor({ comment: 'bob-0' }), 'b0.sor'); // oldest of all
    const bob2 = s.put('bob', fakeSor({ comment: 'bob-1' }), 'b1.sor');
    const alice: string[] = [];
    for (let i = 0; i < 10; i++) alice.push(s.put('alice', fakeSor({ comment: `alice-${i}` }), `a${i}.sor`).id);
    assert.equal(s.stats().entries, 6);
    assert.ok(s.get('bob', bob.id), "bob's oldest trace is still held");
    assert.ok(s.get('bob', bob2.id));
    assert.equal(s.heldBy('alice'), 4);
    assert.equal(s.get('alice', alice[0]), null, "alice's own oldest went first");
    assert.ok(s.get('alice', alice[9]), 'her newest is held');
    s.close();
  });

  it('with equal counts the owner whose trace is oldest gives one up', () => {
    const s = mk(2);
    const a = s.put('alice', fakeSor({ comment: 'a' }), 'a.sor');
    s.put('bob', fakeSor({ comment: 'b' }), 'b.sor');
    const c = s.put('carol', fakeSor({ comment: 'c' }), 'c.sor');
    assert.equal(s.get('alice', a.id), null);
    assert.ok(s.get('carol', c.id));
    assert.equal(s.stats().entries, 2);
    s.close();
  });
});

describe('the byte cap takes from the owner holding the most bytes', () => {
  const mk = (maxBytes: number) => new TraceStore({ ttlMs: 1e9, maxEntries: 1000, maxBytes, analyze: makeAnalyzer(fakeDeps()), sweepIntervalMs: 0 });
  const scenario = (s: TraceStore) => {
    for (let i = 0; i < 5; i++) {
      s.put('bob', fakeSor({ comment: `bob-${i}` }), 'b.sor');
      s.put('carol', fakeSor({ comment: `carol-${i}` }), 'c.sor');
    }
    s.put('alice', fakeSor({ comment: 'alice-0', pad: 40_000 }), 'a0.sor');
    s.put('alice', fakeSor({ comment: 'alice-1', pad: 40_000 }), 'a1.sor');
  };

  it('three large traces from one owner do not cost two other owners their small ones (this failed before the fix)', () => {
    const probe = mk(1 << 30);
    scenario(probe);
    const cap = probe.stats().bytes + 1000; // room for what is held now, not for a third large trace
    probe.close();

    const s = mk(cap);
    scenario(s);
    assert.equal(s.stats().entries, 12);
    const third = s.put('alice', fakeSor({ comment: 'alice-2', pad: 40_000 }), 'a2.sor');
    assert.equal(s.heldBy('bob'), 5);
    assert.equal(s.heldBy('carol'), 5);
    assert.equal(s.heldBy('alice'), 2, 'alice gave up her own oldest');
    assert.ok(s.get('alice', third.id), 'the trace just stored stays');
    assert.ok(s.stats().bytes <= cap);
    s.close();
  });
});

describe('files a crash leaves behind, and damaged metadata', () => {
  const mk = (dir: string, ttlMs = 1e9) => new TraceStore({ ttlMs, maxEntries: 100, maxBytes: 1 << 30, analyze: makeAnalyzer(fakeDeps()), persistDir: dir, sweepIntervalMs: 0 });

  it('a .sor with no .json (a crash between the two renames) is removed once it is old, not before', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-orphan-'));
    try {
      const s = mk(dir);
      const keep = s.put('k', fakeSor({ comment: 'whole' }), 'a.sor');
      const orphan = join(dir, 'k', 'aaaaaaaaaaaaaaaa.sor');
      writeFileSync(orphan, fakeSor({ comment: 'orphan' }));
      s.sweep();
      assert.ok(existsSync(orphan), 'a fresh one may be a write in progress');
      const old = new Date(Date.now() - 3600_000);
      utimesSync(orphan, old, old);
      s.sweep();
      assert.ok(!existsSync(orphan));
      assert.ok(existsSync(join(dir, 'k', `${keep.id}.sor`)) && existsSync(join(dir, 'k', `${keep.id}.json`)), 'a whole trace is untouched');
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('storing the same bytes over damaged metadata says so (ids only)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-damaged-'));
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => void warnings.push(a.join(' '));
    try {
      const s = mk(dir);
      const bytes = fakeSor({ comment: 'again' });
      const e = s.put('k', bytes, 'a.sor');
      s.setLabels('k', e.id, { 'sor-2': 'splice' });
      s.close();
      writeFileSync(join(dir, 'k', `${e.id}.json`), '{"labels":{"sor-2":"spl');
      const fresh = mk(dir);
      warnings.length = 0;
      fresh.put('k', bytes, 'a.sor');
      assert.ok(warnings.some((w) => w.includes(`k/${e.id}`) && /replacing unreadable metadata/.test(w)));
      assert.ok(!warnings.some((w) => /spl/.test(w)), 'no file text in the log');
      fresh.close();
    } finally {
      console.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('many damaged files are named at most a bounded number of times, and a second sweep adds none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-many-'));
    const warn = console.warn;
    let n = 0;
    console.warn = () => void n++;
    try {
      const s = mk(dir);
      mkdirSync(join(dir, 'k'), { recursive: true });
      for (let i = 0; i < 1100; i++) writeFileSync(join(dir, 'k', `${i.toString(16).padStart(16, '0')}.json`), '{');
      s.sweep();
      const first = n;
      assert.ok(first <= 1001, `${first} warnings`);
      s.sweep();
      assert.equal(n, first, 'a second sweep is quiet');
      s.close();
    } finally {
      console.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('labels saved before a rule existed do not block other changes', () => {
  it('a fault label inside the launch cable does not stop labeling or clearing another event, and can itself be cleared', async () => {
    const ctx = ctxWith(stableDeps());
    const first = await analyzeBytes(ctx, fakeSor({ comment: 'legacy' }), 'a.sor', { launchM: 4500 });
    const id = first.stored.id;
    // As if saved before the launch rule: a fault at 1400 m on a trace whose launch cable now ends at 4500 m.
    (ctx.repo as MemoryTraceRepo).store.setLabels(ctx.principal.ownerKey, id, { 'sor-3': 'fault', 'eng-1': 'bend' });

    await setEventLabel(ctx, id, 'sor-2', 'splice');
    assert.deepEqual(Object.keys((await getStored(ctx, id)).labels ?? {}).sort(), ['eng-1', 'sor-2', 'sor-3']);
    await setEventLabel(ctx, id, 'eng-1', null);
    assert.deepEqual(Object.keys((await getStored(ctx, id)).labels ?? {}).sort(), ['sor-2', 'sor-3']);
    // a change that adds a problem is still refused: moving the fault to another event inside the launch cable
    await assert.rejects(async () => await setEventLabel(ctx, id, 'eng-1', 'fault'), (e: unknown) => e instanceof ServiceError && e.code === 'invalid_label' && /eng-1/.test(e.message));
    assert.equal((await getStored(ctx, id)).labels?.['sor-3'], 'fault', 'and nothing changed');
    // the bad one can be cleared
    await setEventLabel(ctx, id, 'sor-3', null);
    assert.deepEqual(Object.keys((await getStored(ctx, id)).labels ?? {}), ['sor-2']);
    await ctx.repo.close();
  });

  it('the refusal for an event inside a launch cable the analysis assumed says how to get past it', async () => {
    const ctx = ctxWith(stableDeps());
    const first = await analyzeBytes(ctx, fakeSor({ comment: 'inside-msg' }), 'a.sor'); // the first connector, 1000 m, is taken as the launch end
    const man = await addManualEvent(ctx, first.stored.id, 500);
    await assert.rejects(
      async () => await setEventLabel(ctx, first.stored.id, man.event.id, 'fault'),
      (e: unknown) => e instanceof ServiceError && e.code === 'invalid_label' && /inside the launch cable/.test(e.message) && /label it as what it is \(a patch, for example\) first, then label the fault/.test(e.message) && /\bft\b|\bm\b/.test(e.message),
    );
    // Labeling the connector as a patch first, then the fault, works.
    await setEventLabel(ctx, first.stored.id, 'sor-1', 'patch');
    await setEventLabel(ctx, first.stored.id, man.event.id, 'fault');
    assert.equal((await getStored(ctx, first.stored.id)).labels?.[man.event.id], 'fault');
    await ctx.repo.close();
  });
});

describe('storing again over a copy held only on disk', () => {
  let analyses = 0;
  const counting: Deps = { ...fakeDeps(), parseSor: (b) => (analyses++, fakeDeps().parseSor(b)) };
  const mk = (dir: string) => new TraceStore({ ttlMs: 1e9, maxEntries: 100, maxBytes: 1 << 30, analyze: makeAnalyzer(counting), persistDir: dir, sweepIntervalMs: 0 });

  it('does not re-analyze the old copy when it has nothing to carry, and carries its labels when it has', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-disk-'));
    try {
      const bytes = fakeSor({ comment: 'disk' });
      const s1 = mk(dir);
      const e = s1.put('k', bytes, 'a.sor');
      s1.close();

      const s2 = mk(dir); // a restart: only the files remain
      analyses = 0;
      s2.put('k', bytes, 'a.sor', { launchM: 300, inherit: () => ({}) });
      assert.equal(analyses, 1, 'only the new analysis');
      s2.setLabels('k', e.id, { 'sor-2': 'splice' });
      s2.close();

      const s3 = mk(dir);
      analyses = 0;
      const again = s3.put('k', bytes, 'a.sor', { launchM: 400, inherit: (prev) => ({ labels: prev.labels }) });
      assert.equal(analyses, 2, 'the old copy is loaded because it has a label to carry');
      assert.deepEqual(again.labels, { 'sor-2': 'splice' });
      s3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a .json whose .sor is gone gets its own warning, and is swept once it is old', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bsx-nosor-'));
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (...a: unknown[]) => void warnings.push(a.join(' '));
    try {
      const bytes = fakeSor({ comment: 'nosor' });
      const s1 = mk(dir);
      const e = s1.put('k', bytes, 'a.sor');
      s1.close();
      rmSync(join(dir, 'k', `${e.id}.sor`));
      const s2 = mk(dir);
      warnings.length = 0;
      s2.put('k', bytes, 'a.sor');
      assert.ok(warnings.some((w) => w.includes(`k/${e.id}`) && /no trace file/.test(w)));
      assert.ok(!warnings.some((w) => /unreadable/.test(w)));

      // swept: a lone .json, fresh then old
      const lone = join(dir, 'k', 'bbbbbbbbbbbbbbbb.json');
      writeFileSync(lone, JSON.stringify({ expiresAt: Date.now() + 1e9 }));
      s2.sweep();
      assert.ok(existsSync(lone), 'a fresh one may be a delete in progress');
      const old = new Date(Date.now() - 3600_000);
      utimesSync(lone, old, old);
      s2.sweep();
      assert.ok(!existsSync(lone));
      assert.ok(existsSync(join(dir, 'k', `${e.id}.json`)) && existsSync(join(dir, 'k', `${e.id}.sor`)), 'the whole trace stays');
      s2.close();
    } finally {
      console.warn = warn;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
