/**
 * A database connection lost while a transaction holds it (src/db/db.ts, PgDb.transaction): the statement fails as
 * DbError('conn'), the process lives on, and the pool hands out a new connection to the next statement.
 *
 * Without a server: a fake PostgreSQL backend on a local port speaks just enough of the wire protocol (startup, simple
 * queries) and cuts the socket on cue, either while the transaction sits idle between statements or while a statement
 * runs. With TEST_DATABASE_URL: the same on a real server, by pg_terminate_backend from a second connection.
 */
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import pg from 'pg';
import { DbError, PgDb } from '../src/db/db.js';

/** Every uncaught exception while `fn` runs (a lost connection with no 'error' listener is one). */
async function uncaughtDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const listener = (err: unknown) => seen.push(err);
  process.on('uncaughtException', listener);
  try {
    await fn();
    // An 'error' event is emitted on a later tick than the socket's end: give it time to land.
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    process.off('uncaughtException', listener);
  }
  return seen;
}

const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const int16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const msg = (type: string, body: Buffer = Buffer.alloc(0)) => Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
const cstr = (s: string) => Buffer.from(s + '\0');
const ready = (status: 'I' | 'T') => msg('Z', Buffer.from(status));
const complete = (tag: string) => msg('C', cstr(tag));
/** One row of one int4 column `n`. */
const oneRow = (n: number) =>
  Buffer.concat([
    msg('T', Buffer.concat([int16(1), cstr('n'), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(0)])),
    msg('D', Buffer.concat([int16(1), int32(String(n).length), Buffer.from(String(n))])),
    complete('SELECT 1'),
  ]);

/**
 * A fake backend: trust authentication, then simple queries. BEGIN, COMMIT and ROLLBACK are acknowledged; `SELECT 1`
 * answers one row; `SELECT hang()` never answers (a statement that runs). `cut()` destroys every open socket.
 */
async function fakeBackend(): Promise<{ port: number; cut(): void; queries: string[]; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    let started = false;
    let inTx = false;
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (!started) {
          if (buf.length < 4) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          buf = buf.subarray(len);
          started = true;
          sock.write(Buffer.concat([msg('R', int32(0)), msg('S', Buffer.concat([cstr('server_version'), cstr('15.0')])), msg('K', Buffer.concat([int32(1), int32(2)])), ready('I')]));
          continue;
        }
        if (buf.length < 5) return;
        const type = String.fromCharCode(buf[0]);
        const len = buf.readInt32BE(1);
        if (buf.length < len + 1) return;
        const body = buf.subarray(5, len + 1);
        buf = buf.subarray(len + 1);
        if (type === 'X') {
          sock.end();
          return;
        }
        if (type !== 'Q') {
          sock.destroy();
          return;
        }
        const text = body.subarray(0, body.length - 1).toString('utf8');
        queries.push(text);
        if (/^BEGIN\b/i.test(text)) {
          inTx = true;
          sock.write(Buffer.concat([complete('BEGIN'), ready('T')]));
        } else if (text === 'COMMIT' || text === 'ROLLBACK') {
          inTx = false;
          sock.write(Buffer.concat([complete(text), ready('I')]));
        } else if (text === 'SELECT 1 AS n') {
          sock.write(Buffer.concat([oneRow(1), ready(inTx ? 'T' : 'I')]));
        } else if (text === 'SELECT hang()') {
          /* never answered */
        } else {
          sock.destroy();
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    queries,
    cut() {
      for (const s of sockets) s.destroy();
    },
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

const isConn = (e: unknown) => e instanceof DbError && e.code === 'conn';

describe('a connection lost inside a transaction (fake backend, no server)', () => {
  const opened: Array<() => Promise<void>> = [];
  after(async () => {
    for (const c of opened) await c();
  });

  async function rig() {
    const be = await fakeBackend();
    const pool = new pg.Pool({ host: '127.0.0.1', port: be.port, user: 'x', database: 'x', max: 2, connectionTimeoutMillis: 2000 });
    // What openPgDb does: an idle connection that fails is logged, not fatal.
    pool.on('error', () => undefined);
    const db = new PgDb(pool);
    opened.push(async () => {
      await db.close().catch(() => undefined);
      await be.close();
    });
    return { be, db };
  }

  it('cut while the transaction is idle between statements: DbError(conn), no uncaught exception, the next statement works', async () => {
    const { be, db } = await rig();
    let failure: unknown = null;
    const seen = await uncaughtDuring(async () => {
      failure = await db
        .transaction(async (tx) => {
          await tx.query('SELECT 1 AS n');
          be.cut();
          await new Promise((r) => setTimeout(r, 100));
          await tx.query('SELECT 1 AS n');
          return 'committed';
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
    });
    assert.deepEqual(seen, [], 'no uncaught exception');
    assert.ok(isConn(failure), `the transaction failed with DbError(conn), not ${String(failure)}`);
    const { rows } = await db.query<{ n: number }>('SELECT 1 AS n');
    assert.equal(Number(rows[0].n), 1, 'a later statement gets a new connection');
  });

  it('cut while a statement runs: DbError(conn), no uncaught exception, the next statement works', async () => {
    const { be, db } = await rig();
    let failure: unknown = null;
    const seen = await uncaughtDuring(async () => {
      const t = db.transaction(async (tx) => {
        await tx.query('SELECT hang()');
        return 'committed';
      });
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(be.queries.includes('SELECT hang()'), 'the statement is running');
      be.cut();
      failure = await t.then(
        () => null,
        (e: unknown) => e,
      );
    });
    assert.deepEqual(seen, [], 'no uncaught exception');
    assert.ok(isConn(failure), `the transaction failed with DbError(conn), not ${String(failure)}`);
    const { rows } = await db.query<{ n: number }>('SELECT 1 AS n');
    assert.equal(Number(rows[0].n), 1, 'a later statement gets a new connection');
  });
});

const url = process.env.TEST_DATABASE_URL;

describe('a connection lost inside a transaction (real server)', { skip: !url && 'needs TEST_DATABASE_URL' }, () => {
  it('pg_terminate_backend from a second connection, idle and mid-statement: DbError(conn), no uncaught exception, the next statement works', async () => {
    const pool = new pg.Pool({ connectionString: url, max: 3 });
    pool.on('error', () => undefined);
    const db = new PgDb(pool);
    try {
      for (const when of ['idle', 'running'] as const) {
        let failure: unknown = null;
        const seen = await uncaughtDuring(async () => {
          failure = await db
            .transaction(async (tx) => {
              const pid = Number((await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid);
              if (when === 'idle') {
                await db.query('SELECT pg_terminate_backend($1)', [pid]);
                await new Promise((r) => setTimeout(r, 200));
                await tx.query('SELECT 1');
              } else {
                const running = tx.query('SELECT pg_sleep(30)');
                // It can fail before the next line's own answer is back; the await below still gets the error.
                running.catch(() => undefined);
                await new Promise((r) => setTimeout(r, 200));
                await db.query('SELECT pg_terminate_backend($1)', [pid]);
                await running;
              }
              return 'committed';
            })
            .then(
              () => null,
              (e: unknown) => e,
            );
        });
        assert.deepEqual(seen, [], `${when}: no uncaught exception`);
        // 57P01 (admin_shutdown) when the server's FATAL message reached the running statement first, conn otherwise.
        assert.ok(failure instanceof DbError && (failure.code === 'conn' || failure.code === '57P01'), `${when}: a DbError, not ${String(failure)}`);
        const { rows } = await db.query<{ n: number }>('SELECT 1 AS n');
        assert.equal(Number(rows[0].n), 1, `${when}: a later statement gets a new connection`);
      }
    } finally {
      await db.close();
    }
  });
});
