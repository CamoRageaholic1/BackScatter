/**
 * An erase racing a statistics flush, on a real PostgreSQL server (TEST_DATABASE_URL; skipped without one: PGlite runs one
 * statement at a time, so it never shows a statement waiting on another transaction's lock). Review finding, 2026-12-15:
 * a flush whose snapshot predates the erase, held up on another flush's usage_daily row, used to commit raw events of the
 * erased person after the erase had deleted theirs. Now the erase waits for the flushes under way and deletes their raw
 * events too (src/db/sql.ts USAGE_FLUSH_LOCK, USAGE_FORGET_LOCK). The daily totals keep the id alone, as the Privacy text says.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import type { Db, Queryable } from '../src/db/db.js';
import { erasePerson } from '../src/db/people.js';
import { ensureOrg } from '../src/db/pg-trace-repo.js';
import { UsageWriter, type UsageEvent } from '../src/db/usage.js';
import { DEFAULT_ORG_ID } from '../src/principal.js';
import type { AnalyzeFn } from '../src/store.js';
import { databaseKit, sharedTestDb } from './pg-kit.js';

const url = process.env.TEST_DATABASE_URL;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ev = (over: Partial<UsageEvent> = {}): UsageEvent => ({ action: 'upload', surface: 'rest', ok: true, ...over });

/** Poll until `cond` holds (or fail after `ms`). */
async function until(what: string, cond: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

describe('an erase racing a statistics flush (real PostgreSQL)', { skip: !url && 'needs TEST_DATABASE_URL' }, () => {
  after(async () => {
    if (url) await (await sharedTestDb()).close();
  });

  it('a flush that began before the erase leaves no raw event of the erased person (review finding, 2026-12-15)', async () => {
    const kit = await databaseKit(await sharedTestDb()).open({ analyze: (() => { throw new Error('no traces here'); }) as unknown as AnalyzeFn });
    const db = kit.db;
    const orgId = await ensureOrg(db, DEFAULT_ORG_ID);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO principals (org_id, kind, issuer, subject, owner_key) VALUES ($1, 'person', 'https://issuer.example', 'race-1', 'race_1') RETURNING id`,
      [orgId],
    );
    const person = rows[0].id;
    const waiting = async (sql: string) => (await db.query<{ n: number }>(sql)).rows[0].n > 0;

    // C: another instance's flush, holding its usage_daily row (an anonymous upload) open until released
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // (held open whether the writer runs its flush as one statement, as before the fix, or in a transaction)
    const holdOpen = <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction(async (tx) => { const r = await fn(tx); await held; return r; });
    const holding: Db = { ...db, query: (sql, params) => holdOpen((tx) => tx.query(sql, params)), exec: db.exec.bind(db), close: db.close.bind(db), transaction: holdOpen };
    const other = new UsageWriter({ db: holding, orgId, perPerson: true, warn: () => undefined });
    other.record(ev());
    const otherDone = other.flush();
    await until('the other flush to write', () => waiting(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`));

    // A: this flush, with the person's ask and the same anonymous upload: it starts (its snapshot sees the person active)
    // and waits on C's usage_daily row
    const mine = new UsageWriter({ db, orgId, perPerson: true, warn: () => undefined });
    mine.record(ev({ action: 'ask', principalId: person }));
    mine.record(ev());
    const mineDone = mine.flush();
    await until('this flush to wait on the other', () => waiting(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'WITH u AS%'`));

    // B: the erase. It marks the account erased, then waits for this flush before deleting the raw events (before the fix
    // it finished here, with nothing of the person's to delete yet).
    let erased = false;
    const erase = erasePerson(db, kit.repo, { id: orgId, slug: DEFAULT_ORG_ID }, person).then((r) => ((erased = true), r));
    await until('the erase to finish or wait', async () => erased || (await waiting(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)));

    release();
    await Promise.all([otherDone, mineDone]);
    const r = await erase;
    assert.equal('ok' in r && r.ok, true, JSON.stringify(r));
    assert.deepEqual([other.stats().written, mine.stats().written], [1, 2], 'both flushes wrote');

    const left = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM usage_events WHERE principal_id = $1`, [person]);
    assert.equal(left.rows[0].n, 0, 'no raw event of the erased person');
    const status = await db.query<{ status: string }>(`SELECT status FROM principals WHERE id = $1`, [person]);
    assert.equal(status.rows[0].status, 'erased');
    const anon = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM usage_events WHERE principal_id IS NULL`);
    assert.equal(anon.rows[0].n, 2, "the anonymous events stay");
    await kit.close();
  });
});
