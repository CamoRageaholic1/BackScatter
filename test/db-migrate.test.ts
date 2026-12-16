/**
 * The migration runner (src/db/migrate.ts) and the first schema (migrations/0001_init.sql), on the test database
 * (test/pg-kit.ts: PGlite in process, or TEST_DATABASE_URL). Each test gets an empty schema of its own.
 * The backbone plan's two named checks: a rerun applies nothing, and a migration whose file changed is refused.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { DbError, PgDb, pgPoolConfig, SQLSTATE, type Db } from '../src/db/db.js';
import { checksumOf, loadMigrations, migrate, MIGRATE_LOCK_TIMEOUT_MS, MigrationError, migrationsDir, pendingMigrations } from '../src/db/migrate.js';
import { findOrg, usageCounts, USAGE_ACTIONS, USAGE_OUTCOMES, USAGE_PULSES, USAGE_SOURCES, USAGE_STATUSES, USAGE_SURFACES, USAGE_WAVELENGTHS, UsageWriter, type UsageEvent } from '../src/db/usage.js';
import { sharedTestDb, type TestDb } from './pg-kit.js';
import { testConfig } from './service-doubles.js';

let tdb: TestDb;
before(async () => {
  tdb = await sharedTestDb();
});
after(async () => tdb.close());

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
/** The migrations this build ships, in order (migrations/). */
const SHIPPED = ['0001_init.sql', '0002_traces_org_sha.sql', '0003_traces_last_upload.sql', '0004_terms_version_plus.sql', '0005_usage_vocab.sql'];
/** A migrations folder of our own: 0001 copied from the real one, plus any extra files. */
function folder(extra: Record<string, string> = {}): string {
  const d = mkdtempSync(join(tmpdir(), 'bsx-mig-'));
  dirs.push(d);
  copyFileSync(join(migrationsDir(), '0001_init.sql'), join(d, '0001_init.sql'));
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(d, name), sql);
  return d;
}
const tables = async (db: Db) =>
  (await db.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1`)).rows.map((r) => r.t);
const recorded = async (db: Db) => (await db.query<{ version: number; name: string; checksum: string }>(`SELECT version, name, checksum FROM schema_migrations ORDER BY version`)).rows.map((r) => ({ ...r, version: Number(r.version) }));

describe('the migration runner', () => {
  it('applies every migration on an empty database, and a rerun applies nothing and changes nothing', async () => {
    const db = await tdb.scratch();
    const first = await migrate(db);
    assert.deepEqual(first, { applied: SHIPPED.map((_, i) => i + 1), current: SHIPPED.length });
    assert.deepEqual(await tables(db), ['blobs', 'orgs', 'principals', 'schema_migrations', 'traces', 'usage_daily', 'usage_events']);
    const rec = await recorded(db);
    assert.deepEqual(rec, SHIPPED.map((name, i) => ({ version: i + 1, name, checksum: checksumOf(readFileSync(join(migrationsDir(), name), 'utf8')) })));
    for (let i = 0; i < 3; i++) assert.deepEqual(await migrate(db), { applied: [], current: SHIPPED.length });
    assert.deepEqual(await recorded(db), rec);
    assert.deepEqual(await pendingMigrations(db), []);
  });

  it('two runs at once apply each file once', async () => {
    const db = await tdb.scratch();
    const d = folder({ '0002_more.sql': 'CREATE TABLE more_things (a integer);' });
    const runs = await Promise.all([migrate(db, loadMigrations(d)), migrate(db, loadMigrations(d)), migrate(db, loadMigrations(d))]);
    assert.deepEqual(runs.flatMap((r) => r.applied).sort(), [1, 2]);
    assert.deepEqual((await recorded(db)).map((r) => r.version), [1, 2]);
  });

  it('refuses a migration whose file changed after it was applied, and applies nothing after it', async () => {
    const db = await tdb.scratch();
    const d = folder();
    await migrate(db, loadMigrations(d));
    writeFileSync(join(d, '0001_init.sql'), readFileSync(join(d, '0001_init.sql'), 'utf8') + '\n-- a quiet edit\n');
    writeFileSync(join(d, '0002_after.sql'), 'CREATE TABLE after_the_edit (a integer);');
    const refused = (e: unknown) => e instanceof MigrationError && /Migration 1 \(0001_init\.sql\) was changed after it was applied/.test(e.message) && !/CREATE|quiet/.test(e.message);
    await assert.rejects(migrate(db, loadMigrations(d)), refused);
    await assert.rejects(pendingMigrations(db, loadMigrations(d)), refused);
    assert.ok(!(await tables(db)).includes('after_the_edit'), 'nothing after the refusal was applied');
    assert.deepEqual((await recorded(db)).map((r) => r.version), [1]);
  });

  it('a CRLF checkout of the same file is not a changed file', async () => {
    const db = await tdb.scratch();
    const d = folder();
    await migrate(db, loadMigrations(d));
    writeFileSync(join(d, '0001_init.sql'), readFileSync(join(d, '0001_init.sql'), 'utf8').replace(/\n/g, '\r\n'));
    assert.deepEqual(await migrate(db, loadMigrations(d)), { applied: [], current: 1 });
  });

  it('refuses a database that has a migration this build does not know (newer than the code)', async () => {
    const db = await tdb.scratch();
    await migrate(db, loadMigrations(folder({ '0002_future.sql': 'CREATE TABLE future (a integer);' })));
    await assert.rejects(migrate(db, loadMigrations(folder())), (e: unknown) => e instanceof MigrationError && /has migration 2 \(0002_future\.sql\), which this build does not have/.test(e.message));
  });

  it('a migration that fails rolls back whole; once fixed it applies', async () => {
    const db = await tdb.scratch();
    const d = folder({ '0002_half.sql': 'CREATE TABLE half_done (a integer);\nSELECT * FROM no_such_table;' });
    await assert.rejects(migrate(db, loadMigrations(d)), (e: unknown) => e instanceof DbError && e.code === SQLSTATE.undefinedTable);
    assert.ok(!(await tables(db)).includes('half_done'), 'the first statement of the failed file was rolled back');
    assert.deepEqual((await recorded(db)).map((r) => r.version), [1], 'the file before it stays applied');
    writeFileSync(join(d, '0002_half.sql'), 'CREATE TABLE half_done (a integer);');
    assert.deepEqual((await migrate(db, loadMigrations(d))).applied, [2]);
  });

  it('the two files that slipped past the first filter are refused before anything runs (a $ in a name, an escaped quote)', async () => {
    const db = await tdb.scratch();
    const slips: Array<[string, string]> = [
      ['CREATE TABLE slip_t (a$x$ int);\nCOMMIT;\nCREATE TABLE slip_u (b$x$ int);\n', 'COMMIT'],
      ["CREATE TABLE slip_t (a text DEFAULT E'\\'');\nCOMMIT;\nCREATE TABLE slip_u (b text DEFAULT '');\n", 'COMMIT'],
      ["CREATE TABLE slip_t (a text DEFAULT e'\\'');\nCREATE INDEX CONCURRENTLY slip_i ON slip_t (a);\nCREATE TABLE slip_u (b text DEFAULT '');\n", 'CONCURRENTLY'],
    ];
    for (const [sql, stmt] of slips) {
      const d = folder({ '0002_slip.sql': sql });
      assert.throws(() => loadMigrations(d), (e: unknown) => e instanceof MigrationError && e.message.startsWith(`Migration file 0002_slip.sql holds ${stmt}`), sql);
    }
    await migrate(db);
    assert.ok(!(await tables(db)).some((t) => t.startsWith('slip_')));
  });

  it('a file that ends its transaction anyway (past the text check) stops the run, names the file and is not recorded', async () => {
    const db = await tdb.scratch();
    const files = loadMigrations(folder());
    const sql = 'CREATE TABLE half_one (a int);\nCOMMIT;\nCREATE TABLE half_two (a int);\n';
    // Built by hand, so the text check in loadMigrations is not in the way: this is the runner's own check.
    const bad = { version: 2, name: '0002_half.sql', sql, checksum: checksumOf(sql) };
    await assert.rejects(migrate(db, [...files, bad]), (e: unknown) => e instanceof MigrationError && /^Migration 2 \(0002_half\.sql\) ended its transaction while it ran/.test(e.message));
    assert.deepEqual((await recorded(db)).map((r) => r.version), [1], 'not recorded');
    // What was committed cannot be undone: the point is that it is loud, and named.
    assert.ok((await tables(db)).includes('half_one'));
  });

  it('REFRESH MATERIALIZED VIEW CONCURRENTLY, which runs in a transaction, is allowed and applies', async () => {
    const db = await tdb.scratch();
    const d = folder({ '0002_view.sql': 'CREATE MATERIALIZED VIEW org_count AS SELECT 1 AS one;\nCREATE UNIQUE INDEX org_count_one ON org_count (one);\nREFRESH MATERIALIZED VIEW CONCURRENTLY org_count;\n' });
    assert.deepEqual((await migrate(db, loadMigrations(d))).applied, [1, 2]);
  });

  it('a migration step waits at most MIGRATE_LOCK_TIMEOUT_MS for a lock, set inside its transaction after the migration lock', async () => {
    const db = await tdb.scratch();
    const d = folder({ '0002_lock_wait.sql': "CREATE TABLE lock_wait AS SELECT current_setting('lock_timeout') AS v;" });
    await migrate(db, loadMigrations(d));
    assert.equal((await db.query<{ v: string }>('SELECT v FROM lock_wait')).rows[0].v, '3s');
    assert.equal(MIGRATE_LOCK_TIMEOUT_MS, 3_000, 'below the default DB_STATEMENT_TIMEOUT_MS of 5 s');
  });

  it(
    'on a real server: a migration statement longer than DB_STATEMENT_TIMEOUT_MS applies with the migration pool; the service pool stops it',
    { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL' },
    async () => {
      // A schema of its own, migrated through pools opened as the service and bsx db migrate open them (default settings).
      const url = process.env.TEST_DATABASE_URL!;
      const settings = testConfig({ DATABASE_URL: url, BLOB_DIR: '/nonexistent-not-opened' }).database!;
      assert.equal(settings.statementTimeoutMs, 5000, 'the default request limit');
      const schema = 't_' + randomBytes(6).toString('hex');
      const admin = new pg.Client({ connectionString: url });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      const open = (purpose: 'service' | 'migrate') => {
        const pool = new pg.Pool({ ...pgPoolConfig(settings, purpose), options: `-c search_path=${schema}` });
        pool.on('error', () => undefined);
        return new PgDb(pool);
      };
      const files = loadMigrations(folder({ '0002_slow.sql': 'SELECT pg_sleep(7);\nCREATE TABLE after_the_wait (a int);\n' }));
      const service = open('service');
      const job = open('migrate');
      try {
        await assert.rejects(migrate(service, files), (e: unknown) => e instanceof DbError, 'the request limits stop it');
        assert.deepEqual(await migrate(job, files), { applied: [2], current: 2 });
        assert.ok((await tables(job)).includes('after_the_wait'));
      } finally {
        await service.close();
        await job.close();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      }
    },
  );

  it('0004 applies on a database that already has 0001 to 0003 and a person who agreed to the terms: the version may hold + and 48 characters', async () => {
    const db = await tdb.scratch();
    const first3 = loadMigrations().slice(0, 3);
    assert.deepEqual(await migrate(db, first3), { applied: [1, 2, 3], current: 3 });
    const ORG = '00000000-0000-4000-8000-000000000001';
    await db.query(`INSERT INTO orgs (id, slug) VALUES ($1, 'acme')`, [ORG]);
    const person = (owner: string, version: string) =>
      db.query(`INSERT INTO principals (org_id, kind, owner_key, issuer, subject, terms_version, terms_accepted_at) VALUES ($1, 'person', $2, 'https://login.example/t', $2, $3, now())`, [ORG, owner, version]);
    await person('u0000000001', '2026-11-27');
    await assert.rejects(person('u0000000002', '2026-11-27+a1b2c3d4'), (e: unknown) => e instanceof DbError && e.code === SQLSTATE.checkViolation, 'refused before 0004');
    assert.deepEqual(await migrate(db), { applied: [4, 5], current: SHIPPED.length });
    await person('u0000000002', '2026-11-27+a1b2c3d4');
    await person('u0000000003', 'v'.repeat(48));
    for (const bad of ['v'.repeat(49), '2026-11-27 a1b2', '2026/11/27', '']) {
      await assert.rejects(person('u0000000009', bad), (e: unknown) => e instanceof DbError && e.code === SQLSTATE.checkViolation, JSON.stringify(bad));
    }
    const { rows } = await db.query<{ v: string }>(`SELECT terms_version AS v FROM principals ORDER BY owner_key`);
    assert.deepEqual(rows.map((r) => r.v), ['2026-11-27', '2026-11-27+a1b2c3d4', 'v'.repeat(48)], 'the row from before 0004 is kept as it was');
  });

  it('refuses badly named and out-of-sequence files before touching the database', () => {
    assert.throws(() => loadMigrations(folder({ '0002_Bad-Name.sql': 'SELECT 1;' })), (e: unknown) => e instanceof MigrationError && /not named NNNN_name\.sql/.test(e.message));
    assert.throws(() => loadMigrations(folder({ '0003_gap.sql': 'SELECT 1;' })), (e: unknown) => e instanceof MigrationError && /out of sequence: expected number 2/.test(e.message));
    assert.deepEqual(loadMigrations().map((m) => m.name), SHIPPED);
  });

  it('applies the later migrations cleanly on a database that already has 0001 (with rows in it)', async () => {
    const db = await tdb.scratch();
    assert.deepEqual(await migrate(db, loadMigrations(folder())), { applied: [1], current: 1 });
    await db.query(`INSERT INTO orgs (id, slug) VALUES ('00000000-0000-4000-8000-000000000001', 'acme')`);
    await db.query(`INSERT INTO principals (id, org_id, kind, owner_key) VALUES ('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-000000000001', 'key', 'k0000000001')`);
    await db.query(`INSERT INTO blobs (org_id, sha256, size, refs) VALUES ('00000000-0000-4000-8000-000000000001', $1, 10, 1)`, ['ab'.repeat(32)]);
    await db.query(`INSERT INTO blobs (org_id, sha256, size, refs) VALUES ('00000000-0000-4000-8000-000000000001', $1, 10, 1), ('00000000-0000-4000-8000-000000000001', $2, 10, 1)`, ['cd'.repeat(32), 'ef'.repeat(32)]);
    // Three traces stored before 0003 (their last upload is filled in later, by the sweep: test/pg-trace-repo.test.ts).
    const old = [
      { sha: 'ab', created: '2026-11-01T00:00:00Z', access: '2026-11-02T00:00:00Z', expires: '2027-11-01T00:00:00Z' },
      { sha: 'cd', created: '2026-11-01T00:00:00Z', access: '2026-11-20T00:00:00Z', expires: '2027-11-11T00:00:00Z' },
      { sha: 'ef', created: '2026-11-01T00:00:00Z', access: '2026-11-05T00:00:00Z', expires: '2026-12-01T00:00:00Z' },
    ];
    for (const t of old) {
      await db.query(
        `INSERT INTO traces (org_id, owner_id, id, sha256, file_name, size, header, version, gen, created_at, last_access_at, expires_at)
         VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', $1, $2, 'a.sor', 10, '{}', 1, 1, $3, $4, $5)`,
        [t.sha.repeat(8), t.sha.repeat(32), t.created, t.access, t.expires],
      );
    }
    const later = SHIPPED.slice(1).map((_, i) => i + 2);
    assert.deepEqual(await migrate(db), { applied: later, current: SHIPPED.length });
    assert.deepEqual(await pendingMigrations(db), []);
    const { rows } = await db.query<{ sha256: string; up: Date | string | null; ex: Date | string }>(`SELECT sha256, last_upload_at AS up, expires_at AS ex FROM traces ORDER BY sha256`);
    assert.deepEqual(rows.map((r) => r.up), [null, null, null], 'no last upload time is guessed by the migration');
    assert.deepEqual(rows.map((r) => new Date(r.ex).toISOString()), old.map((t) => new Date(t.expires).toISOString()), 'no expiry moved');
  });
});

describe('the first schema', () => {
  let db: Db;
  const ORG = '00000000-0000-4000-8000-000000000001';
  const ORG2 = '00000000-0000-4000-8000-000000000002';
  const P1 = '00000000-0000-4000-8000-0000000000a1';
  const P2 = '00000000-0000-4000-8000-0000000000a2';
  const SHA = 'ab'.repeat(32);
  before(async () => {
    db = await tdb.scratch();
    await migrate(db);
    await db.query(`INSERT INTO orgs (id, slug) VALUES ($1, 'acme'), ($2, 'other')`, [ORG, ORG2]);
    await db.query(`INSERT INTO principals (id, org_id, kind, owner_key) VALUES ($1, $2, 'key', 'k0000000001'), ($3, $4, 'key', 'k0000000002')`, [P1, ORG, P2, ORG2]);
    await db.query(`INSERT INTO blobs (org_id, sha256, size, refs) VALUES ($1, $2, 10, 1), ($3, $2, 10, 1)`, [ORG, SHA, ORG2]);
  });
  const trace = (over: Record<string, unknown> = {}) => {
    const r: Record<string, unknown> = { org_id: ORG, owner_id: P1, id: SHA.slice(0, 16), sha256: SHA, file_name: 'a.sor', size: 10, header: '{}', version: 1, gen: 1, created_at: '2026-11-28T00:00:00Z', last_access_at: '2026-11-28T00:00:00Z', last_upload_at: '2026-11-28T00:00:00Z', expires_at: '2026-11-29T00:00:00Z', ...over };
    const cols = Object.keys(r);
    return db.query(`INSERT INTO traces (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(r));
  };
  const refusedWith = (code: string) => (e: unknown) => e instanceof DbError && e.code === code;

  it('a trace is keyed by its owner, and its id is the first 16 characters of its sha256', async () => {
    await trace();
    await assert.rejects(trace({ id: 'cd'.repeat(8) }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(trace({ sha256: 'AB'.repeat(32), id: 'AB'.repeat(8) }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(trace(), refusedWith(SQLSTATE.uniqueViolation));
    await db.query(`DELETE FROM traces`);
  });

  it("a trace cannot name an owner of another organization, nor another organization's blob", async () => {
    await assert.rejects(trace({ owner_id: P2 }), refusedWith(SQLSTATE.foreignKeyViolation));
    await assert.rejects(trace({ org_id: ORG2 }), refusedWith(SQLSTATE.foreignKeyViolation));
    await assert.rejects(trace({ sha256: 'cd'.repeat(32), id: 'cd'.repeat(8) }), refusedWith(SQLSTATE.foreignKeyViolation), 'no blob row for those bytes');
  });

  it('expected length, launch, labels and hand-added events are checked as the store checks them', async () => {
    await assert.rejects(trace({ expected_length_m: 0.5 }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(trace({ expected_length_m: 400001 }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(trace({ launch_m: -1 }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(trace({ labels: '[]' }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(trace({ added: '{}' }), refusedWith(SQLSTATE.checkViolation));
    await trace({ expected_length_m: 1200, launch_m: 1000, labels: '{"sor-2":"splice"}', added: '[]' });
    await db.query(`DELETE FROM traces`);
  });

  it('a person is one issuer and subject, a person row needs both, and terms acceptance comes with its time', async () => {
    const person = (owner: string, over: Record<string, unknown> = {}) => {
      const r: Record<string, unknown> = { org_id: ORG, kind: 'person', owner_key: owner, issuer: 'https://login.example/t', subject: 'sub-1', ...over };
      const cols = Object.keys(r);
      return db.query(`INSERT INTO principals (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(r));
    };
    await person('u0000000001', { terms_version: '2026-11-27', terms_accepted_at: '2026-11-28T00:00:00Z' });
    await assert.rejects(person('u0000000002'), refusedWith(SQLSTATE.uniqueViolation), 'the same issuer and subject is the same person');
    await assert.rejects(person('u0000000003', { subject: null }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(person('u0000000004', { subject: 'sub-4', terms_version: '2026-11-27' }), refusedWith(SQLSTATE.checkViolation));
    await assert.rejects(person('u0000000005', { subject: 'sub-5', role: 'owner' }), refusedWith(SQLSTATE.checkViolation));
    // Unique within an organization: the same person, and the same owner id, in another one is another row.
    await person('u0000000001', { org_id: ORG2 });
    await assert.rejects(person('u0000000001', { org_id: ORG2, subject: 'sub-6' }), refusedWith(SQLSTATE.uniqueViolation), 'one owner id per organization');
    await db.query(`INSERT INTO principals (org_id, kind, owner_key) VALUES ($1, 'key', 'k0000000001')`, [ORG2]);
  });

  it('daily statistics have one row per set of dimensions, nulls included (NULLS NOT DISTINCT, Postgres 15)', async () => {
    const row = () => db.query(`INSERT INTO usage_daily (org_id, day, action, ok, n, ok_n, ms_sum) VALUES ($1, '2026-11-28', 'upload', true, 1, 1, 5)`, [ORG]);
    await row();
    await assert.rejects(row(), refusedWith(SQLSTATE.uniqueViolation));
    await assert.rejects(db.query(`INSERT INTO usage_events (org_id, action, ok) VALUES ($1, 'read_file_text', true)`, [ORG]), refusedWith(SQLSTATE.checkViolation), 'actions are an enumerated set');
  });

  it("a statistics row names a principal of its own organization only, or none", async () => {
    await db.query(`INSERT INTO usage_events (org_id, principal_id, action, ok) VALUES ($1, $2, 'upload', true), ($1, NULL, 'ask', true)`, [ORG, P1]);
    await assert.rejects(db.query(`INSERT INTO usage_events (org_id, principal_id, action, ok) VALUES ($1, $2, 'upload', true)`, [ORG, P2]), refusedWith(SQLSTATE.foreignKeyViolation));
    await assert.rejects(db.query(`INSERT INTO usage_daily (org_id, principal_id, day, action, ok, n, ok_n, ms_sum) VALUES ($1, $2, '2026-11-28', 'ask', true, 1, 1, 5)`, [ORG, P2]), refusedWith(SQLSTATE.foreignKeyViolation));
  });

  it("the traces that use one organization's bytes are found by an index (every blob row removal looks for them)", async () => {
    const { rows } = await db.query<{ def: string }>(`SELECT indexdef AS def FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'traces_org_sha'`);
    assert.equal(rows.length, 1, 'traces_org_sha is there');
    assert.match(rows[0].def, /ON \S*traces USING btree \(org_id, sha256\)$/);
  });

  it('a trace may have no last upload time (stored by an older service), and the retention and the backfill are indexed by organization', async () => {
    await trace({ last_upload_at: null });
    await db.query(`DELETE FROM traces`);
    const def = async (name: string) => (await db.query<{ def: string }>(`SELECT indexdef AS def FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1`, [name])).rows.map((r) => r.def);
    const [retention] = await def('traces_org_retention');
    assert.match(retention, /USING btree \(org_id, \(\(?expires_at - last_upload_at\)?\)\)$/);
    const [unknown] = await def('traces_org_upload_unknown');
    assert.match(unknown, /USING btree \(org_id\) WHERE \(last_upload_at IS NULL\)$/);
  });

  it('a database error carries its SQLSTATE and nothing of the statement or the row', async () => {
    const err = await trace({ file_name: 'secret-cable-name.sor', id: 'zz' }).catch((e: unknown) => e);
    assert.ok(err instanceof DbError);
    assert.equal(err.message, `database error (SQLSTATE ${SQLSTATE.checkViolation})`);
    assert.deepEqual(Object.keys(err).sort(), ['code', 'name'], 'no detail, constraint, table or value field');
  });
});

describe('statistics hold fixed words and bounded numbers only (ISC-58, migration 0005)', () => {
  let db: Db;
  const ORG = '00000000-0000-4000-8000-000000000001';
  const P1 = '00000000-0000-4000-8000-0000000000a1';
  const P2 = '00000000-0000-4000-8000-0000000000a2';
  before(async () => {
    db = await tdb.scratch();
    await migrate(db);
    await db.query(`INSERT INTO orgs (id, slug) VALUES ($1, 'acme')`, [ORG]);
    await db.query(`INSERT INTO principals (id, org_id, kind, owner_key) VALUES ($1, $2, 'key', 'k0000000001')`, [P1, ORG]);
    await db.query(`INSERT INTO principals (id, org_id, kind, owner_key, status) VALUES ($1, $2, 'key', 'k0000000002', 'erased')`, [P2, ORG]);
  });
  const refusedWith = (code: string) => (e: unknown) => e instanceof DbError && e.code === code;
  const columns = async (table: string) =>
    (await db.query<{ c: string; t: string }>(`SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`, [table])).rows.map((r) => `${r.c} ${r.t}`);
  const checks = async (table: string) =>
    (await db.query<{ name: string; def: string }>(`SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'c'`, [table])).rows;
  const TEXT = ['action', 'surface', 'status', 'source', 'outcome', 'ai_model'];

  it('the usage tables have exactly these columns: who (an id, or none), when, and fixed words and numbers', async () => {
    // Read from the live schema after every migration: a new column fails here until it is reviewed against ISC-58.
    const dims = ['action text', 'surface text', 'ok boolean', 'status text', 'source text', 'fallback boolean', 'outcome text', 'wavelength_nm integer', 'pulse_ns integer', 'ai_model text'];
    assert.deepEqual(await columns('usage_events'), ['id bigint', 'org_id uuid', 'principal_id uuid', 'ts timestamp with time zone', ...dims, 'duration_ms integer']);
    assert.deepEqual(await columns('usage_daily'), ['org_id uuid', 'principal_id uuid', 'day date', ...dims, 'n bigint', 'ok_n bigint', 'ms_sum bigint']);
  });

  it("every text column is checked against a fixed list (the model's name against a model id's shape), and the lists are the writer's", async () => {
    const listOf = (def: string) => [...def.matchAll(/'([^']*)'::text/g)].map((m) => m[1]);
    const numbersOf = (def: string) => (/ARRAY\[([0-9, ]+)\]/.exec(def)?.[1] ?? '').split(',').map((x) => Number(x.trim()));
    for (const table of ['usage_events', 'usage_daily']) {
      const defs = await checks(table);
      const on = (col: string) => defs.filter((d) => new RegExp(`\\b${col}\\b`).test(d.def));
      const vocab = (col: string) => {
        const lists = on(col).map((d) => d.def).filter((d) => /= ANY \(ARRAY\[/.test(d));
        assert.equal(lists.length, 1, `${table}.${col}: one list (${on(col).map((d) => d.name).join(', ')})`);
        return lists[0];
      };
      assert.deepEqual(listOf(vocab('action')), [...USAGE_ACTIONS], `${table}.action`);
      assert.deepEqual(listOf(vocab('surface')), [...USAGE_SURFACES], `${table}.surface`);
      assert.deepEqual(listOf(vocab('status')), [...USAGE_STATUSES], `${table}.status`);
      assert.deepEqual(listOf(vocab('source')), [...USAGE_SOURCES], `${table}.source`);
      assert.deepEqual(listOf(vocab('outcome')), [...USAGE_OUTCOMES], `${table}.outcome`);
      assert.deepEqual(numbersOf(vocab('wavelength_nm')), [...USAGE_WAVELENGTHS], `${table}.wavelength_nm`);
      assert.deepEqual(numbersOf(vocab('pulse_ns')), [...USAGE_PULSES], `${table}.pulse_ns`);
      assert.ok(on('ai_model').some((d) => d.name === `${table}_ai_model_shape`), `${table}.ai_model is checked`);
      for (const col of TEXT) assert.ok(on(col).length > 0, `${table}.${col} has a check`);
    }
  });

  it('no text column takes a trace id, a file name, a distance, a cable, fiber or place name, an address or a key', async () => {
    const forbidden = ['a1b2c3d4e5f60718', 'abcdef', 'Northline A-1.sor', 'span-12.sor', 'tc1 001', 'pole-10', '1234.5', '1234.5 m', '1234m', '4,048 ft', '10.0.0.4', 'test-key-0123456789abcdef', 'claude-a1b2c3d4e5f60718', 'openai.span-12.sor', 'claude-1234.5 m', 'openai.x-1234m'];
    const tried: string[] = [];
    for (const col of TEXT) {
      for (const v of forbidden) {
        const ev = { org_id: ORG, action: 'upload', ok: true, [col]: v };
        const day = { org_id: ORG, day: '2026-12-01', action: 'upload', ok: true, n: 1, ok_n: 1, ms_sum: 1, [col]: v };
        for (const [table, row] of [['usage_events', ev], ['usage_daily', day]] as const) {
          const cols = Object.keys(row);
          await assert.rejects(db.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row)), refusedWith(SQLSTATE.checkViolation), `${table}.${col} = ${v}`);
          tried.push(`${table}.${col}`);
        }
      }
    }
    assert.equal(tried.length, TEXT.length * forbidden.length * 2);
    for (const [col, v] of [['wavelength_nm', 1234], ['pulse_ns', 1234], ['duration_ms', 3_600_001]] as const) {
      await assert.rejects(db.query(`INSERT INTO usage_events (org_id, action, ok, ${col}) VALUES ($1, 'upload', true, $2)`, [ORG, v]), refusedWith(SQLSTATE.checkViolation), `${col} = ${v}`);
    }
    const { rows } = await db.query<{ n: number }>(`SELECT (SELECT count(*) FROM usage_events)::integer + (SELECT count(*) FROM usage_daily)::integer AS n`);
    assert.equal(rows[0].n, 0, 'nothing was written');
  });

  it("everything the writer can write is accepted: one statement adds the raw events and today's counts; an erased principal is not kept", async () => {
    const w = new UsageWriter({ db, orgId: ORG, perPerson: true, warn: (m) => assert.fail(m) });
    const events: UsageEvent[] = [
      ...USAGE_ACTIONS.map((action): UsageEvent => ({ action, surface: 'rest', ok: true, durationMs: 10 })),
      ...USAGE_STATUSES.map((status): UsageEvent => ({ action: 'refused', surface: 'mcp', ok: false, status })),
      ...USAGE_OUTCOMES.map((outcome): UsageEvent => ({ action: 'ask', surface: 'rest', ok: true, outcome, source: 'model', fallback: false, wavelengthNm: 1550, pulseNs: 100, aiModel: 'claude-opus-5-5', principalId: P1 })),
      ...USAGE_WAVELENGTHS.map((wavelengthNm): UsageEvent => ({ action: 'grade', surface: 'rest', ok: true, wavelengthNm })),
      ...USAGE_PULSES.map((pulseNs): UsageEvent => ({ action: 'grade', surface: 'rest', ok: true, pulseNs })),
      { action: 'review', surface: 'rest', ok: true, aiModel: 'us.anthropic.claude-x-v1:0' },
      { action: 'ask', surface: 'rest', ok: true, aiModel: 'mock model with spaces' },
      { action: 'upload', surface: 'rest', ok: true, principalId: P2 },
      { action: 'upload', surface: 'rest', ok: false, status: 'a1b2c3d4e5f60718' },
    ];
    for (const e of events) w.record(e);
    await w.close();
    assert.deepEqual(w.stats(), { per_person: true, queued: 0, written: events.length, dropped: 0 });
    const n = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0].n);
    assert.equal(await n(`SELECT count(*) AS n FROM usage_events`), events.length);
    assert.equal(await n(`SELECT sum(n) AS n FROM usage_daily`), events.length);
    assert.equal(await n(`SELECT count(*) AS n FROM usage_events WHERE principal_id IS NOT NULL`), USAGE_OUTCOMES.length, "the erased principal's event has none");
    assert.equal(await n(`SELECT count(*) AS n FROM usage_events WHERE ai_model = 'other'`), 1, 'a name that is not a model id is other');
    assert.equal(await n(`SELECT count(*) AS n FROM usage_events WHERE status = 'other'`), 2, "a code that is not the service's is other ('other' itself, and the trace id)");
    // A second flush of the same dimensions adds to today's rows instead of adding rows.
    const rowsBefore = await n(`SELECT count(*) AS n FROM usage_daily`);
    const again = new UsageWriter({ db, orgId: ORG, perPerson: true, warn: (m) => assert.fail(m) });
    for (const action of USAGE_ACTIONS) again.record({ action, surface: 'rest', ok: true, durationMs: 5 });
    await again.close();
    assert.equal(await n(`SELECT count(*) AS n FROM usage_daily`), rowsBefore);
    assert.equal(await n(`SELECT n FROM usage_daily WHERE action = 'compare' AND principal_id IS NULL`), 2);
    assert.equal(await n(`SELECT ms_sum AS n FROM usage_daily WHERE action = 'compare' AND principal_id IS NULL`), 15);
  });

  it('bsx stats reads: the organization by its slug (never created), and the counts per week from the rollup', async () => {
    assert.equal(await findOrg(db, 'acme'), ORG);
    assert.equal(await findOrg(db, 'no-such-org'), null);
    assert.equal(Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM orgs`)).rows[0].n), 1, 'nothing was created');
    await db.query(`INSERT INTO usage_daily (org_id, day, action, ok, n, ok_n, ms_sum) VALUES ($1, '2026-11-30', 'upload', true, 2, 2, 1), ($1, '2026-12-01', 'upload', true, 3, 2, 1), ($1, '2026-12-07', 'refused', false, 4, 0, 0)`, [ORG]);
    const weeks = await usageCounts(db, ORG, { from: '2026-11-30', to: '2026-12-07', group: 'week', by: 'org' });
    assert.deepEqual(weeks.map((w) => [w.period, w.uploads, w.failed, w.refused]), [['2026-11-30', 4, 1, 0], ['2026-12-07', 0, 0, 4]], 'a week starts on Monday');
  });
});
