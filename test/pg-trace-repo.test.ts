/**
 * The database trace driver (src/db/pg-trace-repo.ts) on the test database (test/pg-kit.ts: PGlite in process, or a real
 * server with TEST_DATABASE_URL). It runs the same suites the memory driver runs (test/suites/): the TraceRepo contract,
 * the check-then-write races, the HTTP races under jittered latency, and the ask and review pin tests; then what only a
 * database driver has to show: one version per row across two instances, the stored-trace identity, isolation between
 * owners and organizations, the blob references, the quota, the analysis cache, last use, and no analysis inside a
 * transaction; and the HTTP service wired to it (test/suites/http-db.ts). Fake SOR doubles (test/service-doubles.ts) and
 * simulated plant only.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import { sha256Of } from '../src/blob-store.js';
import { DbError, SQLSTATE, type Db, type Queryable } from '../src/db/db.js';
import { ensureOrg, PgTraceRepo, quotaApplies } from '../src/db/pg-trace-repo.js';
import * as SQL from '../src/db/sql.js';
import { DEFAULT_ORG_ID, principalFor, type Principal } from '../src/principal.js';
import type { AnalyzeFn } from '../src/store.js';
import { analyzeBytes, getStored, makeAnalyzer, sameStoredTrace, ServiceError, setEventLabel } from '../src/tools/service.js';
import type { ServiceCtx } from '../src/tools/types.js';
import { addManualEvent, gradeTrace } from '../src/tools/workbench.js';
import { sharedTestDb, databaseKit, type DatabaseKitRepo, type TestDb } from './pg-kit.js';
import { fakeDeps, fakeSor, testConfig } from './service-doubles.js';
import { askLengthPinSuite } from './suites/ask-length-pin.js';
import { askPinDeleteSuite } from './suites/ask-pin-delete.js';
import { contractSuite, raceSuite } from './suites/repo-contract.js';
import { latencySuite } from './suites/repo-latency.js';
import { httpDbSuite } from './suites/http-db.js';
import { httpStatsSuite } from './suites/http-stats.js';
import { httpEraseSuite } from './suites/http-erase.js';

const tdb: TestDb = await sharedTestDb();
after(async () => tdb.close());
const kit = databaseKit(tdb);

// The test database itself: many apps share one PGlite connection, each in its own schema, and their timers overlap.
describe(`the test database (${tdb.kind})`, () => {
  it('a statement or a transaction runs in its own schema while another schema is used at the same time', async () => {
    const [a, b] = [await tdb.scratch(), await tdb.scratch()];
    await a.exec('CREATE TABLE only_a (n int)');
    await b.exec('CREATE TABLE only_b (n int)');
    for (let i = 0; i < 20; i++) {
      await a.query('SELECT 1');
      await Promise.all([
        b.query('INSERT INTO only_b VALUES (1)'),
        a.query('INSERT INTO only_a VALUES (1)'),
        a.transaction((tx) => tx.query('INSERT INTO only_a VALUES (1)')),
        b.exec('INSERT INTO only_b VALUES (1)'),
      ]);
    }
    assert.equal((await a.query<{ n: number }>('SELECT count(*)::int AS n FROM only_a')).rows[0].n, 40);
    assert.equal((await b.query<{ n: number }>('SELECT count(*)::int AS n FROM only_b')).rows[0].n, 40);
  });
});

contractSuite(kit);
raceSuite(kit);
latencySuite(kit);
askLengthPinSuite(kit);
askPinDeleteSuite(kit);
// The HTTP service wired to the database (backbone step I7), on the same test database (one PGlite per file).
httpDbSuite(tdb);
// Usage statistics over HTTP (backbone step I8).
httpStatsSuite(tdb);
// Deleting all of one's traces and erasing people (backbone step I9, ISC-56).
httpEraseSuite(tdb);

// ── what only the database driver has to show ──

const me = principalFor('test');
const T0 = Date.UTC(2026, 10, 20, 12);
const DAY = 86_400_000;
const kits: DatabaseKitRepo[] = [];
after(async () => {
  for (const k of kits) await k.close();
});

/** An analyzer that counts its calls and can be told it must not run (inside a transaction). */
function counting(): { analyze: AnalyzeFn; calls: () => number } {
  const real = makeAnalyzer(fakeDeps());
  let n = 0;
  return {
    analyze: (b, info) => {
      n++;
      return real(b, info);
    },
    calls: () => n,
  };
}

async function open(o: { analyze?: AnalyzeFn; ttlMs?: number; maxPerOwner?: number; maxBytesPerOwner?: number } = {}) {
  const clock = { t: T0 };
  const k = await databaseKit(tdb, { ...(o.maxPerOwner ? { maxPerOwner: o.maxPerOwner } : {}), ...(o.maxBytesPerOwner ? { maxBytesPerOwner: o.maxBytesPerOwner } : {}) }).open({ analyze: o.analyze ?? makeAnalyzer(fakeDeps()), ttlMs: o.ttlMs ?? 3600_000, now: () => clock.t });
  kits.push(k);
  const ctxOf = (repo: PgTraceRepo, principal: Principal = me): ServiceCtx => ({ config: testConfig(), repo, deps: fakeDeps(), principal });
  return { ...k, clock, ctx: ctxOf(k.repo), ctxOf };
}

/** Every file under the blob folder, as <org>/<xx>/<sha256>. */
function blobFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else out.push(relative(root, p));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/** The blob invariants over the whole schema (a test's own SQL, across owners): each count is a thing that must not be. */
async function invariants(k: DatabaseKitRepo) {
  const q = async (sql: string) => Number((await k.db.query<{ n: number }>(sql)).rows[0].n);
  const refMismatch = await q(`SELECT count(*)::int AS n FROM blobs b WHERE b.refs <> (SELECT count(*) FROM traces t WHERE t.org_id = b.org_id AND t.sha256 = b.sha256)`);
  const traceWithoutBlob = await q(`SELECT count(*)::int AS n FROM traces t WHERE NOT EXISTS (SELECT 1 FROM blobs b WHERE b.org_id = t.org_id AND b.sha256 = t.sha256)`);
  const rows = new Set((await k.db.query<{ k: string }>(`SELECT org_id::text || '/' || sha256 AS k FROM blobs`)).rows.map((r) => r.k));
  const files = new Set(blobFiles(k.root).map((f) => f.replace(/\/[0-9a-f]{2}\//, '/')));
  return { refMismatch, rowWithoutFile: [...rows].filter((r) => !files.has(r)).length, fileWithoutRow: [...files].filter((f) => !rows.has(f)).length, traceWithoutBlob };
}

/** A Db that runs `hook` once a statement with this SQL has returned (and before its caller goes on). */
function hookDb(db: Db, sql: string, hook: () => Promise<void>): Db {
  let fired = false;
  const wrap = (q: Queryable): Queryable => ({
    query: async (s, params) => {
      const r = await q.query(s, params);
      if (s === sql && !fired) {
        fired = true;
        await hook();
      }
      return r as never;
    },
    exec: (s) => q.exec(s),
  });
  return { ...wrap(db), transaction: (fn) => db.transaction((tx) => fn(wrap(tx))), close: () => db.close() };
}

describe(`the database driver (${tdb.kind})`, () => {
  it('one version per row for every instance: a grade read on one instance is refused after a label set on another', async () => {
    const k = await open();
    const a = k.repo;
    const b = k.another();
    const { stored } = await analyzeBytes(k.ctx, fakeSor({ comment: 'two-instances' }), 'two.sor');
    const g = await gradeTrace(k.ctx, stored.id, {});
    await setEventLabel(k.ctxOf(b), stored.id, 'sor-2', 'splice');
    assert.equal(await a.recordGrade(me, stored.id, g.grade.pass, g.stored.rev), false, 'instance A may not record a grade computed before B changed the trace');
    const revs: number[] = [];
    for (let i = 0; i < 6; i++) {
      const repo = i % 2 ? a : b;
      await setEventLabel(k.ctxOf(repo), stored.id, 'sor-2', i % 3 ? 'splice' : 'fault');
      revs.push((await (i % 2 ? b : a).get(me, stored.id))!.rev);
    }
    assert.deepEqual([...revs].sort((x, y) => x - y), revs, 'versions only go up');
    assert.equal(new Set(revs).size, 6, 'each change on either instance made a new version, and the two never handed out the same one');
    assert.equal((await a.get(me, stored.id))!.rev, (await b.get(me, stored.id))!.rev, 'both read the one version of the row');
  });

  it('a delete and a re-upload of the same bytes in the same millisecond is another stored trace; a read on another instance is not', async () => {
    const k = await open();
    const bytes = fakeSor({ comment: 'identity' });
    const first = (await analyzeBytes(k.ctx, bytes, 'id.sor')).stored;
    const elsewhere = await k.another().get(me, first.id);
    assert.ok(sameStoredTrace(first, elsewhere), 'another instance (its own cache, so analyzed again) reads the same stored trace');
    await k.repo.close(); // the cache emptied: the next read analyzes again
    assert.ok(sameStoredTrace(first, await k.repo.get(me, first.id)), 'a reload is the same stored trace');
    await setEventLabel(k.ctx, first.id, 'sor-2', 'splice');
    assert.ok(sameStoredTrace(first, await k.repo.get(me, first.id)), 'a change of labels is a change of the same stored trace');
    assert.equal(await k.repo.delete(me, first.id), true);
    const again = (await analyzeBytes(k.ctx, bytes, 'id.sor')).stored;
    assert.equal(again.createdAt, first.createdAt, 'the clock did not move: createdAt alone cannot tell them apart');
    assert.equal(again.labels, undefined);
    assert.ok(!sameStoredTrace(first, again), 'the same bytes stored again after a delete are another stored trace');
  });

  it("a label another instance sets between the upload's read and its write is seen: 409 labels_would_be_lost, nothing changed", async () => {
    const k = await open();
    const { stored } = await analyzeBytes(k.ctx, fakeSor({ comment: 'peek' }), 'peek.sor');
    // The label lands right after the upload read the row it replaces, before its transaction.
    const racing = k.another({ db: hookDb(k.db, SQL.TRACE_PEEK, () => k.side.setLabels(me, stored.id, { 'sor-2': 'splice' })) });
    const ctx = k.ctxOf(racing);
    await assert.rejects(analyzeBytes(ctx, fakeSor({ comment: 'peek' }), 'peek.sor', { launchM: 300 }), (e: unknown) => e instanceof ServiceError && e.status === 409 && e.code === 'labels_would_be_lost');
    const s = await getStored(k.ctx, stored.id);
    assert.equal(s.launchM, undefined, 'the old analysis is still stored');
    assert.deepEqual(s.labels, { 'sor-2': 'splice' });
  });

  it('no analysis runs inside a transaction (an upload, a replace that carries labels, a cold read, a change, a delete)', async () => {
    let inTx = 0;
    let violations = 0;
    const c = counting();
    const k = await open({
      analyze: (b, info) => {
        if (inTx > 0) violations++;
        return c.analyze(b, info);
      },
    });
    const watched: Db = {
      ...k.db,
      query: (s, p) => k.db.query(s, p),
      exec: (s) => k.db.exec(s),
      transaction: async (fn) => {
        inTx++;
        try {
          return await k.db.transaction(fn);
        } finally {
          inTx--;
        }
      },
      close: () => k.db.close(),
    };
    const repo = k.another({ db: watched });
    const ctx = k.ctxOf(repo);
    const { stored } = await analyzeBytes(ctx, fakeSor({ comment: 'tx' }), 'tx.sor');
    await setEventLabel(ctx, stored.id, 'eng-1', 'bend');
    await addManualEvent(ctx, stored.id, 1250);
    await analyzeBytes(ctx, fakeSor({ comment: 'tx' }), 'tx.sor', { launchM: 1000, allowLabelLoss: true });
    const cold = k.another({ db: watched });
    await cold.get(me, stored.id);
    await cold.setExpected(me, stored.id, 1500);
    await cold.delete(me, stored.id);
    assert.ok(c.calls() >= 3, `analyses ran (${c.calls()})`);
    assert.equal(violations, 0);
  });

  it('owners in one organization share the bytes, never the trace; the bytes go with the last trace that uses them', async () => {
    const k = await open();
    const bob = principalFor('k0000000bob', { kind: 'key' });
    const bytes = fakeSor({ comment: 'shared bytes' });
    const sha = sha256Of(bytes);
    const mine = (await analyzeBytes(k.ctx, bytes, 'mine.sor')).stored;
    await setEventLabel(k.ctx, mine.id, 'sor-2', 'splice');
    await k.repo.setExpected(me, mine.id, 1300);
    const his = (await analyzeBytes(k.ctxOf(k.repo, bob), bytes, 'his.sor')).stored;
    assert.equal(his.id, mine.id, 'the same id: it is the file\'s sha256');
    assert.equal(his.labels, undefined, "nothing of mine is on bob's trace");
    assert.equal(his.expectedM, undefined);
    assert.equal(his.fileName, 'his.sor', 'each owner keeps their own file name');
    assert.equal((await k.repo.get(me, mine.id))!.fileName, 'mine.sor');
    // The file name inside the analysis too (what GET /v1/traces/:id shows): the cached analysis is the first uploader's,
    // and a name can carry a cable id or a place.
    for (const repo of [k.repo, k.another()]) {
      assert.equal((await repo.get(me, mine.id))!.trace.fileName, 'mine.sor');
      assert.equal((await repo.get(bob, his.id))!.trace.fileName, 'his.sor');
    }
    assert.equal(his.trace.fileName, 'his.sor');
    const refs = async () => (await k.db.query<{ refs: number }>(`SELECT refs FROM blobs WHERE sha256 = $1`, [sha])).rows.map((r) => Number(r.refs));
    assert.deepEqual(await refs(), [2]);
    assert.equal(blobFiles(k.root).length, 1, 'one copy of the bytes');
    assert.equal(await k.repo.delete(me, mine.id), true);
    assert.equal(await k.repo.get(me, mine.id), null);
    assert.ok(await k.repo.get(bob, his.id), "bob's trace stays");
    assert.deepEqual(await refs(), [1]);
    assert.equal(blobFiles(k.root).length, 1);
    assert.equal(await k.repo.delete(bob, his.id), true);
    assert.deepEqual(await refs(), [], 'the blob row goes with the last reference');
    assert.deepEqual(blobFiles(k.root), [], 'and the bytes with it');
  });

  it('the same new file uploaded several times at once, by one owner and by two: one row each, one reference each', async () => {
    const k = await open();
    const bob = principalFor('k0000000bob', { kind: 'key' });
    const bytes = fakeSor({ comment: 'at once' });
    const up = (p: Principal) => analyzeBytes(k.ctxOf(k.repo, p), bytes, 'once.sor');
    const done = await Promise.all([up(me), up(me), up(bob), up(me), up(bob)]);
    assert.equal(new Set(done.map((d) => d.stored.id)).size, 1);
    const refs = (await k.db.query<{ refs: number }>(`SELECT refs FROM blobs WHERE sha256 = $1`, [sha256Of(bytes)])).rows.map((r) => Number(r.refs));
    assert.deepEqual(refs, [2], 'one reference per owner, however many uploads raced');
    assert.deepEqual([await k.repo.heldBy(me), await k.repo.heldBy(bob)], [1, 1]);
    assert.equal(blobFiles(k.root).length, 1);
  });

  it("another organization's principal reaches nothing of this one's, on every method, even under the same owner id", async () => {
    const k = await open();
    const acmeId = await ensureOrg(k.db, 'acme');
    const { stored } = await analyzeBytes(k.ctx, fakeSor({ comment: 'org isolation' }), 'org.sor');
    const acme = principalFor('k00000acme1', { kind: 'key', orgId: 'acme' });
    const acmeTest = principalFor('test', { orgId: 'acme' });
    const unknownOrg = principalFor('test', { orgId: 'nowhere' });
    for (const p of [acme, acmeTest, unknownOrg]) {
      assert.equal(await k.repo.get(p, stored.id), null);
      assert.equal(await k.repo.reuse(p, stored.sha256, undefined), null);
      assert.equal(await k.repo.mutate(p, stored.id, () => ({ write: { labels: { 'sor-2': 'fault' } }, result: 1 })), null);
      assert.equal(await k.repo.setExpected(p, stored.id, 1000), null);
      assert.equal(await k.repo.recordGrade(p, stored.id, true, stored.rev), false);
      assert.equal(await k.repo.delete(p, stored.id), false);
      assert.deepEqual(await k.repo.listRows(p, 100), []);
      assert.equal(await k.repo.heldBy(p), 0);
    }
    await assert.rejects(analyzeBytes(k.ctxOf(k.repo, unknownOrg), fakeSor({ comment: 'org isolation' }), 'x.sor'), /organization is not in the database/);
    // acme's own upload of the same bytes is its own trace and its own blob, in its own folder.
    const theirs = (await analyzeBytes(k.ctxOf(k.repo, acme), fakeSor({ comment: 'org isolation' }), 'acme.sor')).stored;
    assert.equal(theirs.id, stored.id);
    assert.equal((await k.repo.get(me, stored.id))!.fileName, 'org.sor');
    const files = blobFiles(k.root);
    assert.equal(files.length, 2);
    assert.ok(files.some((f) => f.startsWith(acmeId + '/')), files.join(' '));
    assert.equal(await k.repo.heldBy(me), 1);
  });

  it('the same key id and the same person in two organizations are two principals: each uploads, each sees only its own', async () => {
    const k = await open();
    await ensureOrg(k.db, 'acme');
    const person = (orgId: string): Principal => Object.freeze({ orgId, ownerKey: 'u00000same1', kind: 'person' as const, person: Object.freeze({ issuer: 'https://accounts.google.com', subject: 'g-123', email: null, org: { kind: 'none' as const }, roles: [], guest: false }) });
    const bytes = fakeSor({ comment: 'two orgs' });
    for (const [a, b] of [
      [principalFor('anon'), principalFor('anon', { orgId: 'acme' })],
      [principalFor('k0000000key', { kind: 'key' }), principalFor('k0000000key', { kind: 'key', orgId: 'acme' })],
      [person('default'), person('acme')],
    ] as const) {
      const ta = (await analyzeBytes(k.ctxOf(k.repo, a), bytes, 'here.sor')).stored;
      await setEventLabel(k.ctxOf(k.repo, a), ta.id, 'sor-2', 'splice');
      const tb = (await analyzeBytes(k.ctxOf(k.repo, b), bytes, 'there.sor')).stored;
      assert.equal(tb.id, ta.id);
      assert.equal(tb.labels, undefined, `${a.kind}: nothing of the first organization's trace`);
      assert.equal((await k.repo.get(b, ta.id))!.trace.fileName, 'there.sor');
      assert.deepEqual((await k.repo.get(a, ta.id))!.labels, { 'sor-2': 'splice' });
      assert.equal(await k.repo.delete(b, tb.id), true);
      assert.ok(await k.repo.get(a, ta.id), `${a.kind}: the other organization's delete left this one's trace`);
    }
    const rows = (await k.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM principals`)).rows[0].n;
    assert.equal(rows, 6, 'three identities, each once per organization');
  });

  it('a person is one issuer and subject: under either owner id the gate gives them, they reach the same traces', async () => {
    const k = await open();
    const person = (ownerKey: string, subject = 'sub-1'): Principal => Object.freeze({ orgId: 'default', ownerKey, kind: 'person' as const, person: Object.freeze({ issuer: 'https://login.example/tenant/v2.0', subject, email: null, org: { kind: 'none' as const }, roles: [], guest: false }) });
    const v1 = person('u00000000v1');
    const v2 = person('u00000000v2');
    const other = person('u00000other', 'sub-2');
    const { stored } = await analyzeBytes(k.ctxOf(k.repo, v1), fakeSor({ comment: 'person' }), 'p.sor');
    assert.ok(await k.repo.get(v2, stored.id), 'the same person under the other owner id');
    assert.deepEqual((await k.repo.listRows(v2, 10)).map((r) => r.id), [stored.id]);
    assert.equal(await k.repo.get(other, stored.id), null, 'another subject is another person');
    assert.equal(await k.repo.get(principalFor('u00000000v1', { kind: 'key' }), stored.id), null, 'a key with the same owner id is not the person');
  });

  it('the per-owner limit refuses one more upload (409 quota_exceeded) instead of dropping the oldest, and leaves no bytes behind', async () => {
    const k = await open({ maxPerOwner: 2 });
    const a = (await analyzeBytes(k.ctx, fakeSor({ comment: 'q1' }), 'q1.sor')).stored;
    await analyzeBytes(k.ctx, fakeSor({ comment: 'q2' }), 'q2.sor');
    const files = blobFiles(k.root);
    const writes = k.blobs.writes;
    await assert.rejects(analyzeBytes(k.ctx, fakeSor({ comment: 'q3' }), 'q3.sor'), (e: unknown) => e instanceof ServiceError && e.status === 409 && e.code === 'quota_exceeded');
    assert.deepEqual(blobFiles(k.root), files, 'the refused upload left no file');
    assert.equal(k.blobs.writes, writes, 'and wrote none: the quota is checked before the file is written');
    assert.equal(await k.repo.heldBy(me), 2);
    assert.ok(await k.repo.get(me, a.id), 'the oldest is still there');
    await analyzeBytes(k.ctx, fakeSor({ comment: 'q1' }), 'q1.sor', { launchM: 900 });
    assert.equal((await k.repo.get(me, a.id))!.launchM, 900, 'a replace at the limit is not one more trace');
    await k.repo.delete(me, a.id);
    await analyzeBytes(k.ctx, fakeSor({ comment: 'q3' }), 'q3.sor');
    assert.equal(await k.repo.heldBy(me), 2);
  });

  it("a committed row has its bytes: a delete's release that removes them between the upload's write and its lock is undone before the upload commits", async () => {
    const k = await open();
    const bob = principalFor('k0000000bob', { kind: 'key' });
    const bytes = fakeSor({ comment: 'window' });
    const mine = (await analyzeBytes(k.ctx, bytes, 'mine.sor')).stored;
    // Bob's upload has written the bytes and read its row; then my delete, the last reference, commits and releases them.
    const racing = k.another({ db: hookDb(k.db, SQL.TRACE_PEEK, async () => {
      await k.side.delete(me, mine.id);
      assert.deepEqual(blobFiles(k.root), [], 'the release removed the file the upload had just written');
    }) });
    const his = (await analyzeBytes(k.ctxOf(racing, bob), bytes, 'his.sor')).stored;
    assert.equal(blobFiles(k.root).length, 1, 'the upload wrote the bytes back before it committed: no after-commit step');
    const warn = console.warn;
    const said: string[] = [];
    console.warn = (m: string) => said.push(m);
    try {
      assert.ok(await k.another().get(bob, his.id), 'another instance reads it at once');
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(said, []);
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it(
    'on a real server: a release waits for an uncommitted upload of the same bytes, sees its row and keeps the file',
    { skip: tdb.kind !== 'server' && 'needs TEST_DATABASE_URL: PGlite runs one transaction at a time, so the release cannot wait on the upload' },
    async () => {
      const k = await open();
      const bob = principalFor('k0000000bob', { kind: 'key' });
      const bytes = fakeSor({ comment: 'gated window' });
      const gate = () => {
        let release!: () => void;
        const p = new Promise<void>((r) => (release = r));
        return { p, release };
      };
      const pending = async (p: Promise<unknown>, ms = 400) => (await Promise.race([p.then(() => 'done', () => 'done'), new Promise((r) => setTimeout(() => r('waiting'), ms))])) as string;
      const gRelease = gate();
      const gCommit = gate();
      let rTx = 0;
      let uTx = 0;
      const R = k.another({ db: { ...k.db, query: (s, p) => k.db.query(s, p), exec: (s) => k.db.exec(s), close: async () => undefined, transaction: async (fn) => (++rTx === 2 ? (await gRelease.p, k.db.transaction(fn)) : k.db.transaction(fn)) } });
      const U = k.another({ db: { ...k.db, query: (s, p) => k.db.query(s, p), exec: (s) => k.db.exec(s), close: async () => undefined, transaction: (fn) => (++uTx === 1 ? k.db.transaction(async (tx) => { const v = await fn(tx); await gCommit.p; return v; }) : k.db.transaction(fn)) } });
      const mine = (await analyzeBytes(k.ctx, bytes, 'mine.sor')).stored;
      const del = R.delete(me, mine.id); // commits the drop of the last reference, then waits before its release
      await new Promise((r) => setTimeout(r, 150));
      const up = analyzeBytes(k.ctxOf(U, bob), bytes, 'his.sor'); // counts its reference and takes the blob's lock, then waits before COMMIT
      await new Promise((r) => setTimeout(r, 300));
      gRelease.release();
      assert.equal(await pending(del), 'waiting', "the release waits for the upload's lock");
      gCommit.release();
      const his = (await up).stored;
      assert.equal(await del, true);
      assert.equal(blobFiles(k.root).length, 1, 'the release saw the committed row and kept the file');
      assert.ok(await k.another().get(bob, his.id));
      assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
    },
  );

  it('many instances, owners and shared files at once: every reference counted, no row without a file, no file without a row', async () => {
    const k = await open();
    const inst = [k.repo, k.another(), k.another()];
    const owners = ['k00000own01', 'k00000own02', 'k00000own03'].map((x) => principalFor(x, { kind: 'key' }));
    const files = [0, 1, 2, 3].map((i) => fakeSor({ comment: `churn-${i}` }));
    const ids = files.map((f) => sha256Of(f).slice(0, 16));
    let seed = 7;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)];
    const warn = console.warn;
    const said: string[] = [];
    console.warn = (m: string) => said.push(m);
    const errors: string[] = [];
    try {
      const worker = async () => {
        for (let n = 0; n < 40; n++) {
          const r = pick(inst);
          const p = pick(owners);
          const i = Math.floor(rnd() * files.length);
          const op = Math.floor(rnd() * 6);
          try {
            if (op === 0) await r.put(p, files[i], 'f.sor', { launchM: pick([undefined, 300, 900]) });
            else if (op === 1) await r.delete(p, ids[i]);
            else if (op === 2) await r.mutate(p, ids[i], (e) => ({ write: { labels: { ...(e.labels ?? {}), 'sor-2': pick(['splice', 'patch'] as const) } }, result: 1 }));
            else if (op === 3) await r.setExpected(p, ids[i], pick([null, 1300, 2000]));
            else if (op === 4) await r.reuse(p, sha256Of(files[i]), undefined);
            else await r.get(p, ids[i]);
          } catch (e) {
            errors.push((e as Error).message);
          }
        }
      };
      await Promise.all(Array.from({ length: 12 }, worker));
    } finally {
      console.warn = warn;
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(said.filter((m) => /missing/.test(m)), [], 'no read found a row without its file');
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('an upload of bytes already stored intact writes nothing; a damaged copy of the right size is rewritten by the next upload', async () => {
    const k = await open();
    const bob = principalFor('k0000000bob', { kind: 'key' });
    const bytes = fakeSor({ comment: 'write once' });
    await analyzeBytes(k.ctx, bytes, 'mine.sor');
    assert.equal(k.blobs.writes, 1);
    await analyzeBytes(k.ctxOf(k.repo, bob), bytes, 'his.sor');
    await analyzeBytes(k.ctx, bytes, 'mine.sor', { launchM: 900 });
    assert.equal(k.blobs.writes, 1, 'two more uploads of the same bytes, no write');
    const [file] = blobFiles(k.root);
    const damaged = new Uint8Array(bytes);
    damaged[damaged.length - 1] ^= 0xff;
    writeFileSync(join(k.root, file), damaged);
    await analyzeBytes(k.ctxOf(k.repo, principalFor('k0000000eve', { kind: 'key' })), bytes, 'eve.sor');
    assert.equal(k.blobs.writes, 2, 'the damaged copy of the same size was rewritten');
    assert.deepEqual(new Uint8Array(readFileSync(join(k.root, file))), bytes);
    assert.ok(await k.another().get(bob, sha256Of(bytes).slice(0, 16)), 'and reads back on a cold instance');
  });

  it('hostile file names stay text in the row: the bytes are stored by digest only', async () => {
    const k = await open();
    const names = ['../../../etc/passwd', '..\\..\\boot.ini', '/abs/path.sor', 'a\u0000b.sor', '%2e%2e%2fx.sor', 'CON', '‮gro.sor', 'x'.repeat(300)];
    for (const [i, name] of names.entries()) await analyzeBytes(k.ctx, fakeSor({ comment: `hostile ${i}` }), name);
    const files = blobFiles(k.root);
    assert.equal(files.length, names.length);
    for (const f of files) assert.match(f, /^[0-9a-f-]{36}\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
    for (const r of await k.repo.listRows(me, 100)) {
      assert.ok(!/[\\/\u0000‮]/.test(r.file_name), r.file_name);
      assert.ok(r.file_name.length <= 80);
    }
  });

  it('a stored file that went missing reads as absent; uploading the same file again brings it back with what the person said', async () => {
    const k = await open();
    const bytes = fakeSor({ comment: 'lost blob' });
    const { stored } = await analyzeBytes(k.ctx, bytes, 'lost.sor');
    await setEventLabel(k.ctx, stored.id, 'sor-2', 'splice');
    await k.repo.setExpected(me, stored.id, 1250);
    for (const f of blobFiles(k.root)) rmSync(join(k.root, f));
    const cold = k.another();
    const warn = console.warn;
    const said: string[] = [];
    console.warn = (m: string) => said.push(m);
    try {
      assert.equal(await cold.get(me, stored.id), null);
    } finally {
      console.warn = warn;
    }
    assert.match(said[0] ?? '', /the file of a stored trace \([0-9a-f]{12}\.\.\.\) is missing/);
    const again = (await analyzeBytes(k.ctxOf(cold), bytes, 'lost.sor')).stored;
    assert.deepEqual([again.labels, again.expectedM], [{ 'sor-2': 'splice' }, 1250]);
    assert.ok(await k.another().get(me, stored.id), 'readable again from a cold instance');
  });

  it('last use is written at most once a minute, and never changes the version', async () => {
    const k = await open();
    const { stored } = await analyzeBytes(k.ctx, fakeSor({ comment: 'touch' }), 'touch.sor');
    const used = async () => (await k.repo.listRows(me, 10))[0].last_used_at;
    assert.equal(await used(), new Date(T0).toISOString());
    k.clock.t = T0 + 30_000;
    await k.repo.get(me, stored.id);
    assert.equal(await used(), new Date(T0).toISOString(), 'a read within the minute writes nothing');
    k.clock.t = T0 + 61_000;
    const r = await k.repo.get(me, stored.id);
    assert.equal(await used(), new Date(T0 + 61_000).toISOString());
    assert.equal(r!.rev, stored.rev);
    assert.equal((await k.repo.get(me, stored.id))!.rev, stored.rev);
  });

  it('an analysis, and the bytes with it, is kept no longer than the trace TTL in an instance, read or not', async () => {
    const c = counting();
    const k = await open({ analyze: c.analyze, ttlMs: 60_000 });
    const { stored } = await analyzeBytes(k.ctx, fakeSor({ comment: 'cache age' }), 'age.sor');
    const before = c.calls();
    await k.repo.get(me, stored.id);
    assert.equal(c.calls(), before, 'the upload left its analysis in the cache');
    k.clock.t += 59_000;
    await k.repo.setExpected(me, stored.id, 1200); // keep the trace alive past its first TTL
    await analyzeBytes(k.ctx, fakeSor({ comment: 'cache age' }), 'age.sor'); // the same file again: a fresh expiry
    assert.equal(c.calls(), before, 'still within the age');
    k.clock.t += 2_000;
    assert.ok(await k.repo.get(me, stored.id));
    assert.equal(c.calls(), before + 1, 'past the age the analysis was dropped and worked out again from the stored bytes');
    assert.equal((await k.repo.stats()).entries, 1);
  });

  it('a cold instance analyzes a trace once for many readers at once, and its cache holds what it read', async () => {
    const c = counting();
    const k = await open({ analyze: c.analyze });
    const { stored } = await analyzeBytes(k.ctx, fakeSor({ comment: 'cache' }), 'cache.sor');
    const before = c.calls();
    const cold = k.another();
    const reads = await Promise.all(Array.from({ length: 6 }, () => cold.get(me, stored.id)));
    assert.equal(c.calls() - before, 1);
    assert.ok(reads.every((r) => r && r.trace === reads[0]!.trace), 'every reader shares the one frozen analysis');
    assert.equal((await cold.stats()).entries, 1);
  });

  it('a change of TRACE_RETENTION_DAYS applies to the traces already stored, both ways: each expires that many days after its last upload', async () => {
    const k = await open({ ttlMs: 365 * DAY });
    const a = (await analyzeBytes(k.ctx, fakeSor({ comment: 'kept-a' }), 'a.sor')).stored;
    k.clock.t = T0 + 10 * DAY;
    const b = (await analyzeBytes(k.ctx, fakeSor({ comment: 'kept-b' }), 'b.sor')).stored;
    // The same file again five days later is an upload: its retention starts again from then.
    k.clock.t = T0 + 15 * DAY;
    assert.equal((await analyzeBytes(k.ctx, fakeSor({ comment: 'kept-b' }), 'b.sor')).reused, true);
    const upload = async (id: string) => new Date((await k.db.query<{ up: Date | string }>(`SELECT last_upload_at AS up FROM traces WHERE id = $1`, [id])).rows[0].up).getTime();
    assert.equal(await upload(a.id), T0);
    assert.equal(await upload(b.id), T0 + 15 * DAY);
    assert.equal((await k.repo.get(me, a.id))!.expiresAt, T0 + 365 * DAY);

    // Lowered to 30 days (the same database, an instance started with the new setting), 40 days after the first upload.
    k.clock.t = T0 + 40 * DAY;
    const low = k.another({ ttlMs: 30 * DAY });
    assert.deepEqual(await low.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 1, blobs: 1, retimed: 2, orphans: 0 });
    assert.equal(await low.get(me, a.id), null, 'past 30 days since its last upload: deleted by the same sweep');
    const lowB = (await low.get(me, b.id))!;
    assert.ok(lowB.expiresAt <= (await upload(b.id)) + 30 * DAY, 'at most its last upload plus 30 days');
    assert.equal(lowB.expiresAt, T0 + 45 * DAY);

    // Raised to 365 days again: the trace still held gets the longer retention, from its own last upload.
    const high = k.another({ ttlMs: 365 * DAY });
    assert.deepEqual(await high.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 0, blobs: 0, retimed: 1, orphans: 0 });
    assert.equal((await high.get(me, b.id))!.expiresAt, T0 + 15 * DAY + 365 * DAY);
    assert.deepEqual(await high.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 0 }, 'a rerun changes nothing');
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('the retention reset is bounded per transaction and per run, and an instance without the lock changes nothing', async () => {
    const k = await open({ ttlMs: 365 * DAY });
    for (const c of ['r1', 'r2', 'r3', 'r4', 'r5']) await analyzeBytes(k.ctx, fakeSor({ comment: c }), `${c}.sor`);
    const low = k.another({ ttlMs: 30 * DAY });
    assert.deepEqual(await low.sweepExpired({ orgSlug: DEFAULT_ORG_ID, retimeBatch: 2, maxRetimeBatches: 2 }), { swept: true, traces: 0, blobs: 0, retimed: 4, orphans: 0 });
    assert.deepEqual(await low.sweepExpired({ orgSlug: DEFAULT_ORG_ID, retimeBatch: 2, maxRetimeBatches: 2 }), { swept: true, traces: 0, blobs: 0, retimed: 1, orphans: 0 });
    const left = Number((await k.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM traces WHERE expires_at <> last_upload_at + interval '30 days'`)).rows[0].n);
    assert.equal(left, 0);
    // Another instance holding the retention lock: this one changes nothing and says it did not sweep.
    const held = k.another({
      ttlMs: 365 * DAY,
      db: { ...k.db, query: (q, p) => k.db.query(q, p), exec: (q) => k.db.exec(q), close: async () => undefined, transaction: (fn) => k.db.transaction((tx) => fn({ exec: (q) => tx.exec(q), query: async (q, p) => (q === SQL.RETENTION_LOCK ? ({ rows: [{ got: false }], rowCount: 1 } as never) : tx.query(q, p)) })) },
    });
    assert.deepEqual(await held.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: false, traces: 0, blobs: 0, retimed: 0, orphans: 0 });
    assert.equal(Number((await k.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM traces WHERE expires_at = last_upload_at + interval '30 days'`)).rows[0].n), 5);
  });

  /** A Db whose blob lock fails: the step that removes a file after its last trace went cannot run. */
  const lockFails = (db: Db): Db => {
    const wrap = (q: Queryable): Queryable => ({ exec: (x) => q.exec(x), query: async (x, p) => (x === SQL.BLOB_LOCK ? Promise.reject(new DbError('57P01')) : q.query(x, p)) });
    return { ...wrap(db), transaction: (fn) => db.transaction((tx) => fn(wrap(tx))), close: async () => undefined };
  };
  const age = (root: string, ms: number) => {
    const t = new Date(Date.now() - ms);
    for (const f of blobFiles(root)) utimesSync(join(root, f), t, t);
  };

  it("a delete whose file cannot be removed still deletes and says so; the sweep's orphan pass removes the file once past its grace period", async () => {
    const k = await open();
    const a = (await analyzeBytes(k.ctx, fakeSor({ comment: 'orphan' }), 'a.sor')).stored;
    const said: string[] = [];
    const broken = k.another({ db: lockFails(k.db), warn: (m) => said.push(m) });
    assert.equal(await broken.delete(me, a.id), true, 'the trace is deleted, and the caller told so');
    assert.equal(said.length, 1);
    assert.match(said[0], /could not be removed now \(SQLSTATE 57P01\); the retention sweep removes it later/);
    assert.doesNotMatch(said[0], new RegExp(a.sha256), 'a digest prefix only');
    const count = async (t: string) => Number((await k.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
    assert.deepEqual([await count('traces'), await count('blobs'), blobFiles(k.root).length], [0, 0, 1], 'no row, one file');
    assert.deepEqual(await k.repo.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 0 }, 'younger than the grace period: kept');
    assert.equal(blobFiles(k.root).length, 1);
    age(k.root, 2 * 3600_000);
    assert.deepEqual(await k.repo.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 1 });
    assert.deepEqual(blobFiles(k.root), [], 'files 0');
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('the orphan pass keeps a file a trace uses, however old, and one an upload brought back under the lock', async () => {
    const k = await open();
    const a = (await analyzeBytes(k.ctx, fakeSor({ comment: 'held' }), 'held.sor')).stored;
    age(k.root, 30 * 86_400_000);
    assert.deepEqual(await k.repo.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 0 });
    assert.equal(blobFiles(k.root).length, 1, 'a file with a row stays');
    assert.ok(await k.another().get(me, a.id));
    // A row that appears between the pass's look and its removal (an upload of the same bytes) keeps the file: the
    // removal checks again under the blob's lock.
    const b = fakeSor({ comment: 'raced' });
    const gone = (await analyzeBytes(k.ctx, b, 'raced.sor')).stored;
    await k.another({ db: lockFails(k.db), warn: () => undefined }).delete(me, gone.id);
    age(k.root, 2 * 3600_000);
    const racing = k.another({ db: hookDb(k.db, SQL.BLOB_ROWS_AMONG, async () => void (await analyzeBytes(k.ctx, b, 'raced.sor'))) });
    assert.deepEqual(await racing.sweepExpired({ orgSlug: DEFAULT_ORG_ID }), { swept: true, traces: 0, blobs: 0, retimed: 0, orphans: 0 });
    assert.equal(blobFiles(k.root).length, 2);
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('the orphan pass is bounded per run and goes on from where it stopped, so every file is looked at in turn', async () => {
    const k = await open();
    const ids: string[] = [];
    for (const c of ['o1', 'o2', 'o3']) ids.push((await analyzeBytes(k.ctx, fakeSor({ comment: c }), `${c}.sor`)).stored.id);
    const broken = k.another({ db: lockFails(k.db), warn: () => undefined });
    for (const id of ids) await broken.delete(me, id);
    age(k.root, 2 * 3600_000);
    const sweeper = k.another();
    const run = async () => (await sweeper.sweepExpired({ orgSlug: DEFAULT_ORG_ID, orphanFiles: 2 })).orphans;
    assert.deepEqual([await run(), blobFiles(k.root).length], [2, 1]);
    assert.deepEqual([await run(), blobFiles(k.root).length], [1, 0]);
    assert.equal(await run(), 0);
  });

  it('a failed upload whose clean-up fails too leaves its file to the orphan pass', async () => {
    const k = await open();
    // The upload's transaction fails, and so does the removal of the file it wrote.
    const failing: Db = (() => {
      const wrap = (q: Queryable): Queryable => ({ exec: (x) => q.exec(x), query: async (x, p) => (x === SQL.TRACE_INSERT || x === SQL.BLOB_LOCK ? Promise.reject(new DbError('57P01')) : q.query(x, p)) });
      return { ...wrap(k.db), transaction: (fn) => k.db.transaction((tx) => fn(wrap(tx))), close: async () => undefined };
    })();
    const up = k.another({ db: failing });
    await assert.rejects(analyzeBytes(k.ctxOf(up), fakeSor({ comment: 'failed' }), 'f.sor'), (e: unknown) => e instanceof DbError);
    assert.equal(blobFiles(k.root).length, 1, 'the file stayed behind');
    age(k.root, 2 * 3600_000);
    assert.equal((await k.repo.sweepExpired({ orgSlug: DEFAULT_ORG_ID })).orphans, 1);
    assert.deepEqual(blobFiles(k.root), []);
  });

  it('the byte quota refuses an upload past it (409 quota_exceeded) before any file is written, and drops nothing', async () => {
    const files = ['b1', 'b2', 'b3'].map((c) => fakeSor({ comment: c }));
    const size = Math.max(...files.map((f) => f.byteLength));
    const k = await open({ maxBytesPerOwner: 2 * size + 1 });
    const a = (await analyzeBytes(k.ctx, files[0], 'b1.sor')).stored;
    await analyzeBytes(k.ctx, files[1], 'b2.sor');
    const writes = k.blobs.writes;
    const before = blobFiles(k.root);
    await assert.rejects(
      analyzeBytes(k.ctx, files[2], 'b3.sor'),
      (e: unknown) => e instanceof ServiceError && e.status === 409 && e.code === 'quota_exceeded' && /of trace files, and this .* MB file would take you past .* MB, the most one person or key may keep/.test(e.message),
    );
    assert.equal(k.blobs.writes, writes, 'no file was written for the refused upload');
    assert.deepEqual(blobFiles(k.root), before);
    assert.equal(await k.repo.heldBy(me), 2, 'nothing dropped');
    await analyzeBytes(k.ctx, files[0], 'b1.sor', { launchM: 900 });
    assert.equal((await k.repo.get(me, a.id))!.launchM, 900, 'a replace of a held trace is not one more');
    const bob = principalFor('k0000000bob', { kind: 'key' });
    assert.ok((await analyzeBytes(k.ctxOf(k.repo, bob), files[2], 'b3.sor')).stored, 'the quota is per person or key');
    await k.repo.delete(me, a.id);
    assert.ok((await analyzeBytes(k.ctx, files[2], 'b3.sor')).stored, 'room again after a delete');
  });

  it('the byte quota holds under the principal lock: an upload that passed the first look is refused when another filled the quota meanwhile, and leaves no file', async () => {
    const files = ['c1', 'c2', 'c3'].map((c) => fakeSor({ comment: c }));
    const size = Math.max(...files.map((f) => f.byteLength));
    const k = await open({ maxBytesPerOwner: 2 * size + 1 });
    await analyzeBytes(k.ctx, files[0], 'c1.sor');
    // After its first look and its file write, before its transaction: another upload by the same person fills the quota.
    const racing = k.another({ maxBytesPerOwner: 2 * size + 1, db: hookDb(k.db, SQL.TRACE_PEEK, async () => void (await analyzeBytes(k.ctx, files[1], 'c2.sor'))) });
    await assert.rejects(analyzeBytes(k.ctxOf(racing), files[2], 'c3.sor'), (e: unknown) => e instanceof ServiceError && e.code === 'quota_exceeded');
    assert.equal(await k.repo.heldBy(me), 2);
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('a full disk under the blob store answers 507 storage_full (ENOSPC and EDQUOT), says so once in the log, and stores no row', async () => {
    const k = await open();
    const said: string[] = [];
    for (const code of ['ENOSPC', 'EDQUOT']) {
      const full = k.another({ warn: (m) => said.push(m), blobs: { ...k.blobs, put: async () => Promise.reject(Object.assign(new Error('the disk ate it'), { code })), get: (o, s) => k.blobs.get(o, s), has: (o, s, n) => k.blobs.has(o, s, n), delete: (o, s) => k.blobs.delete(o, s), list: (o, a, n) => k.blobs.list(o, a, n) } });
      await assert.rejects(analyzeBytes(k.ctxOf(full), fakeSor({ comment: 'full' }), 'full.sor'), (e: unknown) => e instanceof ServiceError && e.status === 507 && e.code === 'storage_full' && !/ENOSPC|EDQUOT|disk ate it/.test(e.message));
    }
    assert.equal(await k.repo.heldBy(me), 0);
    assert.equal(said.length, 2);
    assert.match(said[0], /blob storage is full/);
  });

  it("a principal's row deleted by hand: the next upload looks the principal up again instead of failing on the remembered id", async () => {
    const k = await open();
    const a = (await analyzeBytes(k.ctx, fakeSor({ comment: 'before' }), 'a.sor')).stored;
    const { rows } = await k.db.query<{ id: string }>(`SELECT id FROM principals WHERE owner_key = $1`, [me.ownerKey]);
    const oldId = rows[0].id;
    // An operator removes the principal and what hangs from it, by hand, while the service runs (it never does this).
    await k.db.query(`DELETE FROM traces WHERE owner_id = $1`, [oldId]);
    await k.db.query(`DELETE FROM blobs WHERE sha256 = $1`, [a.sha256]);
    await k.db.query(`DELETE FROM principals WHERE id = $1`, [oldId]);
    const b = (await analyzeBytes(k.ctx, fakeSor({ comment: 'after' }), 'b.sor')).stored;
    const now = (await k.db.query<{ id: string }>(`SELECT id FROM principals WHERE owner_key = $1`, [me.ownerKey])).rows;
    assert.equal(now.length, 1);
    assert.notEqual(now[0].id, oldId, 'recorded again, under a new id');
    assert.ok(await k.repo.get(me, b.id), 'the same instance reads it');
    assert.equal(await k.repo.heldBy(me), 1);
  });

  it('a lowered retention deletes, at the next sweep, the traces now past it and nothing else: not the newer ones, not another organization\'s', async () => {
    const k = await open({ ttlMs: 365 * DAY });
    const bob = principalFor('k0000000bob', { kind: 'key' });
    await ensureOrg(k.db, 'acme');
    const acme = principalFor('test', { orgId: 'acme' });
    const up = async (p: Principal, c: string, at: number) => {
      k.clock.t = at;
      return (await analyzeBytes(k.ctxOf(k.repo, p), fakeSor({ comment: c }), `${c}.sor`)).stored;
    };
    const old = await up(me, 'l-old', T0);
    const mid = await up(me, 'l-mid', T0 + 5 * DAY);
    const recent = await up(me, 'l-recent', T0 + 25 * DAY);
    const bobs = await up(bob, 'l-bob', T0);
    const theirs = await up(acme, 'l-acme', T0);
    k.clock.t = T0 + 40 * DAY;
    const low = k.another({ ttlMs: 30 * DAY });
    const r = await low.sweepExpired({ orgSlug: DEFAULT_ORG_ID });
    assert.deepEqual(r, { swept: true, traces: 3, blobs: 3, retimed: 4, orphans: 0 });
    const left = (await k.db.query<{ id: string; org: string }>(`SELECT t.id, o.slug AS org FROM traces t JOIN orgs o ON o.id = t.org_id ORDER BY o.slug, t.id`)).rows;
    assert.deepEqual(left, [{ id: theirs.id, org: 'acme' }, { id: recent.id, org: DEFAULT_ORG_ID }].sort((a, b) => (a.org + a.id < b.org + b.id ? -1 : 1)), 'only the traces past 30 days since their last upload went');
    for (const gone of [old, mid, bobs]) assert.equal(await low.get(gone === bobs ? bob : me, gone.id), null);
    assert.equal((await low.get(me, recent.id))!.expiresAt, T0 + 25 * DAY + 30 * DAY);
    assert.equal((await k.repo.get(acme, theirs.id))!.expiresAt, T0 + 365 * DAY, "another organization's trace keeps its own retention");
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('traces with no last upload time (stored before migration 0003): the sweep fills it in from the configured retention, inside the known bounds of the true time', async () => {
    const k = await open({ ttlMs: 365 * DAY });
    // Three stored traces, made into what an older service left: no last upload time, the expiry it gave them.
    const same = (await analyzeBytes(k.ctx, fakeSor({ comment: 'b-same' }), 'same.sor')).stored; // stored under 30 days, as now
    const longer = (await analyzeBytes(k.ctx, fakeSor({ comment: 'b-longer' }), 'longer.sor')).stored; // under 365, now 30
    const shorter = (await analyzeBytes(k.ctx, fakeSor({ comment: 'b-shorter' }), 'shorter.sor')).stored; // under 10, now 30
    const set = (id: string, expires: number, access: number) =>
      k.db.query(`UPDATE traces SET last_upload_at = NULL, expires_at = $2, last_access_at = $3 WHERE id = $1`, [id, new Date(expires), new Date(access)]);
    await set(same.id, T0 + 30 * DAY, T0 + 2 * DAY);
    await set(longer.id, T0 + 365 * DAY, T0 + 3 * DAY);
    await set(shorter.id, T0 + 10 * DAY, T0 + 1 * DAY);
    const before = async () => new Map((await k.db.query<{ id: string; ex: Date | string }>(`SELECT id, expires_at AS ex FROM traces`)).rows.map((r) => [r.id, new Date(r.ex).getTime()]));
    const was = await before();
    k.clock.t = T0 + 4 * DAY;
    const sweeper = k.another({ ttlMs: 30 * DAY });
    await sweeper.sweepExpired({ orgSlug: DEFAULT_ORG_ID });
    const rows = new Map((await k.db.query<{ id: string; up: Date | string; ex: Date | string }>(`SELECT id, last_upload_at AS up, expires_at AS ex FROM traces`)).rows.map((r) => [r.id, { up: new Date(r.up).getTime(), ex: new Date(r.ex).getTime() }]));
    assert.equal(rows.get(same.id)!.up, T0, 'stored under the setting in force: exact');
    assert.equal(rows.get(same.id)!.ex, T0 + 30 * DAY, 'and its expiry does not move');
    assert.equal(rows.get(longer.id)!.up, T0 + 3 * DAY, 'stored under a longer retention: its last use, the latest it can have been');
    assert.equal(rows.get(longer.id)!.ex, T0 + 33 * DAY, 'lowered to its last use plus 30 days, never below its last upload plus 30');
    // Stored under a shorter retention: its guess would fall before it was created, so it is its creation time, the
    // earliest its last upload can have been, and it gets the configured retention from then.
    assert.equal(rows.get(shorter.id)!.up, T0, 'never before the trace was created');
    assert.equal(rows.get(shorter.id)!.ex, T0 + 30 * DAY);
    for (const id of [same.id, longer.id]) assert.ok(rows.get(id)!.ex <= was.get(id)!, `${id}: stored under the same or a longer retention, its expiry did not move later`);
    for (const [id, r] of rows) assert.ok(r.up >= T0 && r.up <= T0 + 3 * DAY, `${id}: between its creation and its last use`);
    assert.equal(Number((await k.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM traces WHERE last_upload_at IS NULL`)).rows[0].n), 0);
    assert.deepEqual((await sweeper.sweepExpired({ orgSlug: DEFAULT_ORG_ID })).retimed, 0, 'a rerun changes nothing');
  });

  it('a trace from before 0003 stored under a shorter retention, then the retention raised and lowered: every sweep runs (never 23514), and the expired trace beside it goes', async () => {
    const k = await open({ ttlMs: 30 * DAY });
    const bob = principalFor('k0000000bob', { kind: 'key' });
    const short = (await analyzeBytes(k.ctx, fakeSor({ comment: 'r1-short' }), 'short.sor')).stored;
    // What a service older than 0003 left: stored under 30 days, no last upload time.
    await k.db.query(`UPDATE traces SET last_upload_at = NULL WHERE id = $1`, [short.id]);
    k.clock.t = T0 + 4 * DAY;
    assert.equal((await k.another({ ttlMs: 365 * DAY }).sweepExpired({ orgSlug: DEFAULT_ORG_ID })).swept, true, 'the sweep at 365 days runs');
    // Another owner's trace, uploaded at day 4 and past 90 days by day 100.
    const expired = (await analyzeBytes(k.ctxOf(k.repo, bob), fakeSor({ comment: 'r1-expired' }), 'expired.sor')).stored;
    k.clock.t = T0 + 100 * DAY;
    const r = await k.another({ ttlMs: 90 * DAY }).sweepExpired({ orgSlug: DEFAULT_ORG_ID });
    assert.equal(r.swept, true, 'the sweep at 90 days runs');
    assert.equal(await k.repo.get(bob, expired.id), null, 'the expired trace beside it is swept');
    assert.equal(Number((await k.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM traces`)).rows[0].n), 0, 'both are past 90 days since their last upload (the first, at the latest from its creation)');
    assert.deepEqual(await invariants(k), { refMismatch: 0, rowWithoutFile: 0, fileWithoutRow: 0, traceWithoutBlob: 0 });
  });

  it('a last upload time that would put the expiry before the trace was created (set by hand): the retention reset floors it, and the sweep goes on', async () => {
    const k = await open({ ttlMs: 30 * DAY });
    const t = (await analyzeBytes(k.ctx, fakeSor({ comment: 'r1-floor' }), 'floor.sor')).stored;
    const live = (await analyzeBytes(k.ctx, fakeSor({ comment: 'r1-live' }), 'live.sor')).stored;
    await k.db.query(`UPDATE traces SET last_upload_at = created_at - interval '400 days' WHERE id = $1`, [t.id]);
    k.clock.t = T0 + DAY;
    const r = await k.repo.sweepExpired({ orgSlug: DEFAULT_ORG_ID });
    assert.deepEqual([r.swept, r.retimed, r.traces], [true, 1, 1], 'retimed to just past its creation, and so deleted by the same sweep');
    assert.equal(await k.repo.get(me, t.id), null);
    assert.ok(await k.repo.get(me, live.id), 'the trace with a true last upload is untouched');
  });

  it('the quotas apply to every upload but a replace of a held trace by the same bytes: a held id with other bytes is checked too', async () => {
    const a = 'ab'.repeat(32);
    const b = 'ab'.repeat(8) + 'cd'.repeat(24); // the same first 16 characters, so the same trace id
    assert.equal(quotaApplies(null, a), true, 'a new trace');
    assert.equal(quotaApplies({ live: false, sha256: a }, a), true, 'over an expired row');
    assert.equal(quotaApplies({ live: true, sha256: a }, a), false, 'the same bytes again (another launch length)');
    assert.equal(quotaApplies({ live: true, sha256: a }, b), true, 'other bytes under a held id');
    // Through the driver: the first look reports this id held with other bytes, and the holding at the limit.
    const files = ['h1', 'h2'].map((c) => fakeSor({ comment: c }));
    const size = Math.max(...files.map((f) => f.byteLength));
    const k = await open({ maxBytesPerOwner: 2 * size });
    await analyzeBytes(k.ctx, files[0], 'h1.sor');
    const answer = (selfSha: (sha: string) => string): Db => {
      const wrap = (q: Queryable): Queryable => ({
        exec: (x) => q.exec(x),
        query: async (x, p) => {
          const r = await q.query(x, p);
          if (x !== SQL.TRACE_HOLDING) return r as never;
          return { rows: [{ n: 1, bytes: size + 1, self: true, self_sha256: selfSha(sha256Of(files[1])) }], rowCount: 1 } as never;
        },
      });
      // The first look only (outside any transaction): the check under the lock reads the real rows.
      return { ...wrap(k.db), transaction: (fn) => k.db.transaction(fn), close: async () => undefined };
    };
    const writes = k.blobs.writes;
    const other = k.another({ maxBytesPerOwner: 2 * size, db: answer(() => 'ef'.repeat(32)) });
    await assert.rejects(analyzeBytes(k.ctxOf(other), files[1], 'h2.sor'), (e: unknown) => e instanceof ServiceError && e.code === 'quota_exceeded');
    assert.equal(k.blobs.writes, writes, 'refused before the file was written');
    const same = k.another({ maxBytesPerOwner: 2 * size, db: answer((own) => own) });
    assert.ok((await analyzeBytes(k.ctxOf(same), files[1], 'h2.sor')).stored, 'the same bytes under a held id pass');
  });

  it('a foreign key refusal that a fresh look at the principal does not cure answers as the store being unavailable (a DbError, 503), not an internal error', async () => {
    const k = await open();
    await analyzeBytes(k.ctx, fakeSor({ comment: 'fk-first' }), 'a.sor');
    const fk: Db = (() => {
      const wrap = (q: Queryable): Queryable => ({ exec: (x) => q.exec(x), query: async (x, p) => (x === SQL.TRACE_INSERT ? Promise.reject(new DbError(SQLSTATE.foreignKeyViolation)) : q.query(x, p)) });
      return { ...wrap(k.db), transaction: (fn) => k.db.transaction((tx) => fn(wrap(tx))), close: async () => undefined };
    })();
    await assert.rejects(analyzeBytes(k.ctxOf(k.another({ db: fk })), fakeSor({ comment: 'fk-second' }), 'b.sor'), (e: unknown) => e instanceof DbError && e.code === SQLSTATE.foreignKeyViolation);
    assert.equal(await k.repo.heldBy(me), 1, 'nothing stored');
  });
});
