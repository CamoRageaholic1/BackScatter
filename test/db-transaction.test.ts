/**
 * PgDb.transaction (src/db/db.ts) states its isolation level: READ COMMITTED, whatever the server's or the role's default
 * (default_transaction_isolation), because the locking in src/db/pg-trace-repo.ts and src/db/principals.ts is right only
 * under it. Without a server: the statements a fake pool sees. With TEST_DATABASE_URL: the level a transaction reports
 * on a connection whose default is REPEATABLE READ.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import pg from 'pg';
import { PgDb } from '../src/db/db.js';

describe('a transaction is READ COMMITTED whatever the default', () => {
  it('the first statement on the connection says so (fake pool, no server)', async () => {
    const seen: string[] = [];
    const client = {
      query: async (text: string) => {
        seen.push(text);
        return { rows: [], rowCount: 0 };
      },
      on: () => client,
      off: () => client,
      release: () => undefined,
    };
    const db = new PgDb({ connect: async () => client } as unknown as pg.Pool);
    await db.transaction(async (tx) => tx.query('SELECT 1'));
    assert.deepEqual(seen, ['BEGIN ISOLATION LEVEL READ COMMITTED', 'SELECT 1', 'COMMIT']);
  });

  const url = process.env.TEST_DATABASE_URL;
  it('on a real server whose session default is REPEATABLE READ, the transaction reports read committed', { skip: !url && 'needs TEST_DATABASE_URL' }, async () => {
    const pool = new pg.Pool({ connectionString: url, max: 1, options: '-c default_transaction_isolation=repeatable\\ read' });
    pool.on('error', () => undefined);
    const db = new PgDb(pool);
    try {
      assert.equal((await db.query<{ v: string }>('SELECT current_setting($1) AS v', ['default_transaction_isolation'])).rows[0].v, 'repeatable read', 'the session default took');
      const level = await db.transaction(async (tx) => (await tx.query<{ v: string }>('SELECT current_setting($1) AS v', ['transaction_isolation'])).rows[0].v);
      assert.equal(level, 'read committed');
    } finally {
      await db.close();
    }
  });
});
