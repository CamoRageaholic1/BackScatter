/**
 * The usage statistics writer (src/db/usage.ts) without a database: what an event is reduced to before it is queued (the
 * lists migration 0005 checks again), the bounded queue that fails open with its drops counted, and the window checks of the
 * admin routes and `bsx stats`. The writes themselves, the schema's checks and the HTTP counts run on the test database
 * (test/db-migrate.test.ts, test/suites/http-stats.ts).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DbError, type Db, type Queryable, type QueryResult } from '../src/db/db.js';
import * as SQL from '../src/db/sql.js';
import { DURATION_MAX_MS, modelWord, normalize, pruneUsage, pulseWord, usageWindow, UsageWriter, wavelengthWord, type UsageEvent } from '../src/db/usage.js';

const P = '00000000-0000-4000-8000-0000000000a1';
const ev = (over: Partial<UsageEvent> = {}): UsageEvent => ({ action: 'upload', surface: 'rest', ok: true, ...over });

/** A Db that records the flushes it is given, or fails each one with a SQLSTATE. */
function fakeDb(o: { fail?: string } = {}): Db & { flushes: unknown[][] } {
  const flushes: unknown[][] = [];
  const query = async <R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> => {
    if (sql === SQL.USAGE_FLUSH_LOCK) return { rows: [], rowCount: 1 } as unknown as QueryResult<R>; // the flush's shared lock
    assert.equal(sql, SQL.USAGE_FLUSH);
    if (o.fail) throw new DbError(o.fail);
    flushes.push([...(params ?? [])]);
    return { rows: [], rowCount: 0 } as unknown as QueryResult<R>;
  };
  const q: Queryable = { query, exec: async () => undefined };
  return { flushes, query, exec: q.exec, transaction: (fn) => fn(q), close: async () => undefined } as Db & { flushes: unknown[][] };
}

describe('what a usage event is reduced to (ISC-58)', () => {
  it('an unknown action is not counted; an unknown status is "other"; nothing but the lists passes', () => {
    assert.equal(normalize({ ...ev(), action: 'read_file' as never }, false), null);
    assert.equal(normalize(ev({ ok: false, status: 'a1b2c3d4e5f60718' }), false)!.status, 'other', 'a trace id is not a status');
    assert.equal(normalize(ev({ ok: false, status: 'Northline A-1.sor' }), false)!.status, 'other', 'a file name is not a status');
    assert.equal(normalize(ev({ ok: false, status: 'trace_not_found' }), false)!.status, 'trace_not_found');
    assert.equal(normalize(ev({ surface: 'sftp' as never }), false)!.surface, null);
    assert.equal(normalize(ev({ outcome: 'maybe' as never }), false)!.outcome, null);
    assert.equal(normalize(ev({ source: 'file' as never }), false)!.source, null);
  });

  it('the principal is kept only with STATS_PER_PERSON, and only as a uuid', () => {
    assert.equal(normalize(ev({ principalId: P }), false)!.principalId, null);
    assert.equal(normalize(ev({ principalId: P }), true)!.principalId, P);
    assert.equal(normalize(ev({ principalId: 'k-test-key' }), true)!.principalId, null, 'a key id is not a principal id');
  });

  it('a wavelength and a pulse width are snapped to the standard OTDR values, a duration is bounded', () => {
    assert.deepEqual([1550, 1551, 1310, 1308, 1625, 850, 1234, 1700, NaN].map(wavelengthWord), [1550, 1550, 1310, 1310, 1625, 850, null, null, null]);
    assert.deepEqual([100, 110, 275, 1000, 1, 0.5, 100001, 20000, 3].map(pulseWord), [100, 100, 300, 1000, 3, null, null, 20000, 3]);
    assert.equal(normalize(ev({ durationMs: 12.6 }), false)!.durationMs, 13);
    assert.equal(normalize(ev({ durationMs: 9e9 }), false)!.durationMs, DURATION_MAX_MS);
    assert.equal(normalize(ev({ durationMs: -1 }), false)!.durationMs, null);
  });

  it('an AI model is its configured name in lower case when it fits the pattern, else "other"', () => {
    assert.equal(modelWord('claude-opus-5-5'), 'claude-opus-5-5');
    assert.equal(modelWord('openai.gpt-oss-120b'), 'openai.gpt-oss-120b');
    assert.equal(modelWord('us.anthropic.claude-x-v1:0'), 'us.anthropic.claude-x-v1:0');
    assert.equal(modelWord('Claude-Opus-5-5'), 'claude-opus-5-5');
    assert.equal(modelWord('anthropic.claude-3-5-sonnet-20240620-v1:0'), 'anthropic.claude-3-5-sonnet-20240620-v1:0');
    // Only a model id fits: never a trace id, a file name, a distance, a cable, fiber or place name, an address or a key.
    for (const bad of ['a1b2c3d4e5f60718', 'claude-a1b2c3d4e5f60718', 'Northline A-1.sor', 'span-12.sor', 'openai.span-12.sor', '1234.5', 'claude-1234.5 m', 'openai.x-1234m', 'tc1-001', 'pole-10', 'test hut', '10.0.0.4', 'mock-good', 'claude opus', 'test-key-0123456789abcdef']) {
      assert.equal(modelWord(bad), 'other', bad);
    }
    assert.equal(modelWord(null), null);
  });
});

describe('the queue: bounded, fails open, drops counted', () => {
  it('holds at most max events; one more is dropped and counted; a flush writes them in one statement', async () => {
    const db = fakeDb();
    const w = new UsageWriter({ db, orgId: 'org', perPerson: false, max: 4, warn: () => undefined });
    // max 4: the second event reaches half and starts a flush; record synchronously past it to fill the queue.
    for (let i = 0; i < 4; i++) w.record(ev());
    await w.flush();
    assert.equal(w.stats().written, 4);
    assert.equal(w.stats().dropped, 0);
    assert.ok(db.flushes.length >= 1);
    const params = db.flushes[0];
    assert.equal(params[0], 'org');
    assert.equal(params.length, 13, 'the organization and twelve arrays');
    // Fill past max without letting the flush run in between: the fifth is dropped.
    const full = new UsageWriter({ db: fakeDb(), orgId: 'org', perPerson: false, max: 4, warn: () => undefined });
    (full as unknown as { flush: () => Promise<void> }).flush = async () => undefined;
    for (let i = 0; i < 5; i++) full.record(ev());
    assert.deepEqual(full.stats(), { per_person: false, queued: 4, written: 0, dropped: 1 });
  });

  it('a failed flush drops its batch, counts it, warns once by SQLSTATE, and never throws', async () => {
    const warned: string[] = [];
    const w = new UsageWriter({ db: fakeDb({ fail: '57P01' }), orgId: 'org', perPerson: false, max: 100, warn: (m) => warned.push(m) });
    w.record(ev());
    w.record(ev({ action: 'ask' }));
    await w.flush();
    w.record(ev());
    await w.flush();
    assert.deepEqual(w.stats(), { per_person: false, queued: 0, written: 0, dropped: 3 });
    assert.equal(warned.length, 1, 'rate limited');
    assert.match(warned[0], /SQLSTATE 57P01/);
  });

  it('one flush at a time: a call while one runs gets that flush, which writes what is queued meanwhile (review finding, 2026-12-15)', async () => {
    // A slow database: the first write waits until released. Before, every call (and every event past half the queue) chained
    // one more flush behind the running one, and a slow or failing database held one link per event.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const written: number[] = [];
    let calls = 0;
    const query = async <R>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> => {
      if (sql === SQL.USAGE_FLUSH_LOCK) return { rows: [], rowCount: 1 } as unknown as QueryResult<R>;
      calls++;
      if (calls === 1) await gate;
      written.push((params?.[1] as unknown[]).length);
      return { rows: [], rowCount: 0 } as unknown as QueryResult<R>;
    };
    const q: Queryable = { query, exec: async () => undefined };
    const db = { query, exec: q.exec, transaction: (fn: (x: Queryable) => unknown) => fn(q), close: async () => undefined } as unknown as Db;
    const w = new UsageWriter({ db, orgId: 'org', perPerson: false, max: 10, warn: () => undefined });
    for (let i = 0; i < 5; i++) w.record(ev()); // the fifth reaches half and starts the flush, which waits on the database
    const running = w.flush();
    for (let i = 0; i < 4; i++) w.record(ev()); // queued while it waits (one more past half: no second flush)
    for (let i = 0; i < 50; i++) assert.equal(w.flush(), running, 'the running flush, not a new one chained behind it');
    release();
    await running;
    assert.deepEqual(written, [5, 4], 'the running flush wrote the first five, then the four queued while it waited');
    assert.deepEqual(w.stats(), { per_person: false, queued: 0, written: 9, dropped: 0 });
    // finished: the next call starts a new flush
    assert.notEqual(w.flush(), running);
  });

  it('close tries once more when the running flush stopped on a failed write with events queued behind it', async () => {
    let fail = true;
    const query = async <R>(sql: string): Promise<QueryResult<R>> => {
      if (sql === SQL.USAGE_FLUSH_LOCK) return { rows: [], rowCount: 1 } as unknown as QueryResult<R>;
      if (fail) {
        fail = false;
        await new Promise((r) => setTimeout(r, 5));
        throw new DbError('57P01');
      }
      return { rows: [], rowCount: 0 } as unknown as QueryResult<R>;
    };
    const q: Queryable = { query, exec: async () => undefined };
    const db = { query, exec: q.exec, transaction: (fn: (x: Queryable) => unknown) => fn(q), close: async () => undefined } as unknown as Db;
    const w = new UsageWriter({ db, orgId: 'org', perPerson: false, max: 10, warn: () => undefined });
    for (let i = 0; i < 5; i++) w.record(ev()); // a flush starts and will fail
    w.record(ev()); // queued behind it
    await w.close();
    assert.deepEqual(w.stats(), { per_person: false, queued: 0, written: 1, dropped: 5 });
  });

  it('after close nothing more is queued: a late event is dropped and counted', async () => {
    const db = fakeDb();
    const w = new UsageWriter({ db, orgId: 'org', perPerson: false, warn: () => undefined });
    w.record(ev());
    await w.close();
    assert.equal(w.stats().written, 1, 'close writes what is left');
    w.record(ev());
    assert.equal(w.stats().dropped, 1);
  });
});

describe('the statistics retention prune', () => {
  /** A Db whose prune deletes always come back full (a backlog that never runs out), counting them. */
  function backlogDb(batch: number): Db & { deletes: () => number } {
    let deletes = 0;
    const query = async <R>(sql: string): Promise<QueryResult<R>> => {
      assert.ok(sql === SQL.USAGE_EVENTS_PRUNE || sql === SQL.USAGE_DAILY_PRUNE);
      deletes++;
      return { rows: [], rowCount: batch } as unknown as QueryResult<R>;
    };
    const q: Queryable = { query, exec: async () => undefined };
    return { query, exec: q.exec, transaction: (fn) => fn(q), close: async () => undefined, deletes: () => deletes } as Db & { deletes: () => number };
  }

  it('runs at most maxBatches deletes per table, and stops after the current batch once shutdown begins (release review L1, 2026-12-15)', async () => {
    const full = backlogDb(10);
    assert.deepEqual(await pruneUsage(full, 'org', { rawDays: 90, dailyDays: 730, batch: 10, maxBatches: 200 }), { events: 2000, days: 2000 });
    assert.equal(full.deletes(), 400, 'a backlog: 200 batches of each table');
    const stopping = backlogDb(10);
    let closing = false;
    const r = await pruneUsage({ ...stopping, query: async (sql: string, p?: readonly unknown[]) => { const out = await stopping.query(sql, p); if (stopping.deletes() === 3) closing = true; return out; } } as Db, 'org', { rawDays: 90, dailyDays: 730, batch: 10, maxBatches: 200, stop: () => closing });
    assert.equal(stopping.deletes(), 3, 'no delete after shutdown began');
    assert.deepEqual(r, { events: 30, days: 0 });
  });
});

describe('the window of a statistics query', () => {
  const today = new Date(Date.UTC(2026, 11, 15, 13));
  it('defaults to the last 30 days up to today (UTC)', () => {
    assert.deepEqual(usageWindow(undefined, undefined, 730, today), { from: '2026-11-16', to: '2026-12-15' });
    assert.deepEqual(usageWindow('2026-12-01', '2026-12-01', 730, today), { from: '2026-12-01', to: '2026-12-01' });
  });
  it('refuses a date that is not one, a reversed window and one longer than STATS_DAILY_DAYS', () => {
    for (const [f, t] of [['2026-02-30', undefined], ['12/01/2026', undefined], [undefined, '2026-13-01'], ['2026-12-10', '2026-12-01']] as const) {
      assert.ok('error' in usageWindow(f, t, 730, today), `${f} ${t}`);
    }
    assert.ok('error' in usageWindow('2024-01-01', '2026-12-15', 730, today));
    assert.ok(!('error' in usageWindow('2025-12-16', '2026-12-15', 365, today)), '365 days inclusive');
    assert.ok('error' in usageWindow('2025-12-15', '2026-12-15', 365, today));
  });
});
