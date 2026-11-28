/**
 * The trace store keeps what a person did: labels and hand-added events survive storing the same file again,
 * saved traces are written atomically, a damaged metadata file is not read as "expired", and one owner cannot
 * push another owner's traces out of the global cap.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { TraceStore } from '../src/store.js';
import { analyzeBytes, getStored, makeAnalyzer, ServiceError, setEventLabel } from '../src/tools/service.js';
import { addManualEvent } from '../src/tools/workbench.js';
import { callTool } from '../src/tools/defs.js';
import type { Deps } from '../src/tools/types.js';
import { fakeAnalyzeTrace, fakeDeps, fakeSor, testCtx } from './service-doubles.js';

const roleOf = (t: { events: Array<{ id: string; role?: string }> }, id: string) => t.events.find((e) => e.id === id)?.role;

/** The fake analysis, except that launch_m=300 no longer finds the engine's eng-1 event. */
function depsWithoutEngEventAt300(): Deps {
  const d = fakeDeps();
  return {
    ...d,
    analyzeTrace: (sor, o) => {
      const t = fakeAnalyzeTrace(sor, o);
      if (o?.launchM !== 300) return t;
      return { ...t, events: t.events.filter((e) => e.id !== 'eng-1'), engineEvents: [] };
    },
  };
}

function ctxWith(deps: Deps) {
  const ctx = testCtx({}, deps);
  ctx.store = new TraceStore({ ttlMs: 1e9, maxEntries: 100, maxBytes: 1 << 28, analyze: makeAnalyzer(deps), sweepIntervalMs: 0 });
  return ctx;
}

describe('storing the same file again keeps labels and hand-added events', () => {
  it('another launch_m: valid labels and hand-added events come along (this failed before the fix)', async () => {
    const ctx = testCtx();
    const bytes = fakeSor({ comment: 'keep' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');
    const man = addManualEvent(ctx, first.stored.id, 500);
    setEventLabel(ctx, first.stored.id, man.event.id, 'patch');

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
    const held = getStored(ctx, first.stored.id);
    assert.equal(roleOf(held.trace, 'sor-2'), 'splice');
    assert.equal(held.added?.length, 1);
    ctx.store.close();
  });

  it('a label the new analysis cannot hold is refused by default, and nothing changes', async () => {
    const ctx = ctxWith(depsWithoutEngEventAt300());
    const bytes = fakeSor({ comment: 'drop' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');

    await assert.rejects(
      analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300 }),
      (e: unknown) => e instanceof ServiceError && e.status === 409 && e.code === 'labels_would_be_lost' && /eng-1/.test(e.message) && !/sor-2/.test(e.message),
    );
    const after = getStored(ctx, first.stored.id);
    assert.equal(after.launchM, undefined, 'the old analysis is still stored');
    assert.equal(roleOf(after.trace, 'sor-2'), 'splice');
    assert.equal(roleOf(after.trace, 'eng-1'), 'bend');
    ctx.store.close();
  });

  it('the MCP analyze_trace tool cannot remove a label, and a replace that loses nothing keeps them all', async () => {
    const ctx = ctxWith(depsWithoutEngEventAt300());
    const bytes = fakeSor({ comment: 'mcp' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');
    const b64 = Buffer.from(bytes).toString('base64');

    const refused = await callTool('analyze_trace', { sor_base64: b64, launch_m: 300 }, ctx, 'mcp');
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, 'labels_would_be_lost');
    assert.equal(roleOf(getStored(ctx, first.stored.id).trace, 'eng-1'), 'bend');

    const ok = await callTool('analyze_trace', { sor_base64: b64, launch_m: 400 }, ctx, 'mcp');
    assert.equal(ok.ok, true);
    const held = getStored(ctx, first.stored.id);
    assert.equal(held.launchM, 400);
    assert.equal(roleOf(held.trace, 'sor-2'), 'splice');
    assert.equal(roleOf(held.trace, 'eng-1'), 'bend');
    ctx.store.close();
  });

  it("with allowLabelLoss (a person's own upload) the rest is kept and the dropped label is reported", async () => {
    const ctx = ctxWith(depsWithoutEngEventAt300());
    const bytes = fakeSor({ comment: 'allow' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    setEventLabel(ctx, first.stored.id, 'eng-1', 'bend');

    const again = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 300, allowLabelLoss: true });
    assert.deepEqual(again.carried?.labels_kept, [{ event_id: 'sor-2', role: 'splice' }]);
    assert.equal(again.carried?.labels_dropped.length, 1);
    assert.equal(again.carried?.labels_dropped[0].event_id, 'eng-1');
    assert.equal(again.carried?.labels_dropped[0].role, 'bend');
    assert.match(again.carried!.labels_dropped[0].reason, /no event eng-1/i);
    assert.ok(again.stored.trace.warnings.some((w) => /could not be kept/.test(w) && /eng-1/.test(w)), 'said in the returned trace');
    assert.equal(roleOf(again.stored.trace, 'sor-2'), 'splice');
    assert.ok(!getStored(ctx, first.stored.id).labels?.['eng-1'], 'the stored labels no longer hold it');
    ctx.store.close();
  });

  it('labels that conflict on the new analysis: the plain ones stay, the report accounts for every label', async () => {
    const ctx = testCtx();
    const bytes = fakeSor({ comment: 'order' });
    const first = await analyzeBytes(ctx, bytes, 'a.sor');
    setEventLabel(ctx, first.stored.id, 'sor-2', 'splice');
    setEventLabel(ctx, first.stored.id, 'sor-1', 'launch');
    setEventLabel(ctx, first.stored.id, 'sor-3', 'end');
    // launch_m 1500 moves sor-1 past the far end (1400 m): launch must come before end
    const again = await analyzeBytes(ctx, bytes, 'a.sor', { launchM: 1500, allowLabelLoss: true });
    assert.ok(again.carried);
    assert.equal(roleOf(again.stored.trace, 'sor-2'), 'splice');
    assert.equal(again.carried!.labels_kept.length + again.carried!.labels_dropped.length, 3);
    assert.deepEqual(again.carried!.labels_dropped.map((d) => d.event_id), ['sor-3'], 'the far end cannot sit before the launch end');
    assert.match(again.carried!.labels_dropped[0].reason, /must come before the far end/);
    ctx.store.close();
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
