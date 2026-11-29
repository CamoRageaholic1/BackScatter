/**
 * The SQL, read as text (no database): the backbone plan's section G rules, checked on every statement in src/db/sql.ts
 * and on the code that runs them.
 *  - Values go in only as $n parameters: no statement holds a `${`, and no other file under src/db/ writes SQL of its own.
 *  - The 404 rule: every statement that reads or writes `traces` names the organization and the owner, so no statement
 *    finds a trace by id alone, and another owner's id is the same empty result as an absent one.
 *  - Every statement on `blobs` names the organization.
 *  - The Postgres 15 baseline: nothing from a later release (MERGE ... RETURNING, JSON_TABLE, uuidv7, OLD/NEW in RETURNING,
 *    ANY_VALUE ...).
 */
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { forbiddenStatement, loadMigrations, MigrationError, migrationsDir } from '../src/db/migrate.js';
import * as SQL from '../src/db/sql.js';

const statements = (Object.entries(SQL) as Array<[string, unknown]>).filter((e): e is [string, string] => typeof e[1] === 'string');
const SRC_DB = join(import.meta.dirname, '..', 'src', 'db');

describe('the SQL (src/db/sql.ts)', () => {
  it('every export is a statement, and none is built from a template value', () => {
    assert.ok(statements.length >= 30, `${statements.length} statements`);
    assert.equal(statements.length, Object.keys(SQL).length, 'nothing but statements in the file');
    for (const [name, sql] of statements) assert.ok(!sql.includes('${'), name);
    const text = readFileSync(join(SRC_DB, 'sql.ts'), 'utf8');
    assert.ok(!text.includes('${'), 'no template value anywhere in the file');
  });

  it('no other file under src/db/ writes SQL: they run the statements from sql.ts', () => {
    const verbs = /[`'"]\s*(SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|BEGIN|COMMIT|SET|TRUNCATE)\b/i;
    for (const f of readdirSync(SRC_DB)) {
      if (f === 'sql.ts' || !f.endsWith('.ts')) continue;
      const text = readFileSync(join(SRC_DB, f), 'utf8');
      const lines = text.split('\n').filter((l) => verbs.test(l) && !/^\s*(\/?\*|\/\/)/.test(l));
      // The pool's own transaction control (BEGIN, COMMIT, ROLLBACK) is the one exception: fixed words, no values.
      const other = lines.filter((l) => !/(['"])(BEGIN|COMMIT|ROLLBACK)\1/.test(l));
      assert.deepEqual(other, [], f);
    }
  });

  it('every statement on traces names the organization and the owner (the 404 rule)', () => {
    const onTraces = statements.filter(([, sql]) => /\btraces\b/.test(sql));
    assert.deepEqual(statements.filter(([, sql]) => /\btraces\b/.test(sql) && !/WHERE org_id = \$2 AND owner_id = \$3\b/.test(sql) && !/^\s*INSERT INTO traces\b/m.test(sql)).map((e) => e[0]).sort(), ['BLOB_DROP_UNUSED', 'BLOB_RECOUNT', 'TRACE_BACKFILL', 'TRACE_RETIME', 'TRACE_SWEEP_EXPIRED'], 'the sweep, its backfill and retention reset and its two blob checks are the only statements on traces that are not one owner\'s');
    assert.ok(onTraces.length >= 14, onTraces.map((s) => s[0]).join(', '));
    for (const [name, sql] of onTraces) {
      if (name === 'TRACE_SWEEP_EXPIRED') {
        // The exception, the retention sweep (no request runs it): one organization's rows ($3) by their expiry only; it
        // returns no trace id and nothing a request could read, and finds no row by an id.
        assert.match(sql, /WHERE traces\.org_id = \$3 AND traces\.expires_at <= c\.t ORDER BY traces\.expires_at LIMIT \$2 FOR UPDATE OF traces SKIP LOCKED/, name);
        assert.match(sql, /RETURNING traces\.org_id, traces\.sha256$/, name);
        assert.doesNotMatch(sql, /\bid = \$/, name);
        continue;
      }
      if (name === 'TRACE_BACKFILL') {
        // The sweep's backfill (no request runs it): one organization's rows ($1) with no last upload time, set from their
        // own expiry and last use, never later than either and never before its creation. It returns nothing and finds no row by an id.
        assert.match(sql, /FROM traces WHERE traces\.org_id = \$1 AND traces\.last_upload_at IS NULL LIMIT \$3 FOR UPDATE OF traces SKIP LOCKED/, name);
        assert.match(sql, /SET last_upload_at = greatest\(least\(traces\.expires_at - \(\$2::bigint \* interval '1 millisecond'\), traces\.last_access_at\), traces\.created_at\)/, name);
        assert.doesNotMatch(sql, /RETURNING/, name);
        assert.doesNotMatch(sql, /\bid = \$/, name);
        continue;
      }
      if (name === 'TRACE_RETIME') {
        // The sweep's retention reset (no request runs it): one organization's rows ($1) whose retention is not the
        // configured one ($2), set from their own last upload. It returns nothing and finds no row by an id.
        assert.match(sql, /FROM traces WHERE traces\.org_id = \$1 AND \(\(traces\.expires_at - traces\.last_upload_at\) < \$2::bigint \* interval '1 millisecond' OR \(traces\.expires_at - traces\.last_upload_at\) > \$2::bigint \* interval '1 millisecond'\) LIMIT \$3 FOR UPDATE OF traces SKIP LOCKED/, name);
        assert.match(sql, /SET expires_at = greatest\(traces\.last_upload_at \+ \(\$2::bigint \* interval '1 millisecond'\), traces\.created_at \+ interval '1 millisecond'\)/, name);
        assert.doesNotMatch(sql, /RETURNING/, name);
        assert.doesNotMatch(sql, /\bid = \$/, name);
        continue;
      }
      if (name === 'BLOB_DROP_UNUSED' || name === 'BLOB_RECOUNT') {
        // The sweep's checks on one organization's bytes: whether, or how many, traces name them. No trace column comes back.
        assert.match(sql, /\(SELECT (1|count\(\*\)::integer) FROM traces WHERE traces\.org_id = \$1 AND traces\.sha256 = \$2\)/, name);
        assert.match(sql, /RETURNING (sha256|refs)$/, name);
        continue;
      }
      if (/^\s*INSERT INTO traces\b/m.test(sql)) {
        // An insert names them as its first values.
        assert.match(sql, /INSERT INTO traces \(org_id, owner_id, id,/, name);
        assert.match(sql, /SELECT \$2::uuid, \$3::uuid, \$4::text,/, name);
        continue;
      }
      assert.match(sql, /WHERE org_id = \$2 AND owner_id = \$3\b/, name);
    }
  });

  it('every statement on blobs names the organization', () => {
    for (const [name, sql] of statements.filter(([, s]) => /\bblobs\b/.test(s))) {
      assert.ok(/WHERE org_id = \$1 AND sha256 = (\$2|ANY\(\$2::text\[\]\))/.test(sql) || /INSERT INTO blobs \(org_id, sha256,/.test(sql), name);
    }
  });

  it('a migration file may not hold a transaction statement or CONCURRENTLY; comments, strings and DO bodies are not read', () => {
    const bad: Array<[string, string]> = [
      ['CREATE TABLE a (x int);\nCOMMIT;\nCREATE TABLE b (x int);', 'COMMIT'],
      ['begin;\nCREATE TABLE a (x int);', 'BEGIN'],
      ['CREATE TABLE a (x int); ROLLBACK', 'ROLLBACK'],
      ['CREATE TABLE a (x int);\n  end ;', 'END'],
      ['START TRANSACTION; SELECT 1;', 'START TRANSACTION'],
      ['SAVEPOINT s; SELECT 1; RELEASE s;', 'SAVEPOINT'],
      ['ABORT;', 'ABORT'],
      ["PREPARE TRANSACTION 'x';", 'PREPARE TRANSACTION'],
      ['CREATE INDEX CONCURRENTLY i ON t (x);', 'CONCURRENTLY'],
      ['DROP INDEX\nconcurrently i;', 'CONCURRENTLY'],
      ['REINDEX INDEX CONCURRENTLY i;', 'CONCURRENTLY'],
      ['ALTER TABLE p DETACH PARTITION c CONCURRENTLY;', 'CONCURRENTLY'],
      ['CREATE UNIQUE INDEX CONCURRENTLY i ON t (x);', 'CONCURRENTLY'],
      ['CREATE TABLE t (a$x$ int); COMMIT; CREATE TABLE u (b$x$ int);', 'COMMIT'],
      ["CREATE TABLE t (a text DEFAULT E'\\''); COMMIT; CREATE TABLE u (b text DEFAULT '');", 'COMMIT'],
      ["INSERT INTO t VALUES (e'\\''); CREATE INDEX CONCURRENTLY i ON t (a); SELECT '';", 'CONCURRENTLY'],
      ['COMMIT AND CHAIN;', 'COMMIT'],
      ["ROLLBACK PREPARED 'x';", 'ROLLBACK'],
      ['CREATE TABLE a(); /* c */COMMIT;', 'COMMIT'],
    ];
    for (const [sql, want] of bad) assert.equal(forbiddenStatement(sql), want, sql);
    const fine = [
      "-- COMMIT; is in a comment\nCREATE TABLE a (x int);",
      '/* BEGIN; /* nested */ COMMIT; */ SELECT 1;',
      "INSERT INTO t VALUES ('COMMIT; ROLLBACK; it''s text');",
      'CREATE TABLE "end" (x int); SELECT "commit" FROM "end";',
      'DO $$ BEGIN PERFORM 1; END $$;',
      'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $body$ BEGIN RETURN 1; END; $body$;',
      "SELECT 'CONCURRENTLY';",
      'REFRESH MATERIALIZED VIEW CONCURRENTLY mv;',
      "SELECT 'a\\'; SELECT 1;",
      'SELECT $1$x$1$;',
      'CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $fn$ BEGIN RETURN 1; END $fn$;',
      'CREATE TABLE begin_times (began timestamptz, ended timestamptz);',
    ];
    for (const sql of fine) assert.equal(forbiddenStatement(sql), null, sql);
    assert.equal(forbiddenStatement(readFileSync(join(import.meta.dirname, '..', 'migrations', '0001_init.sql'), 'utf8')), null);
  });

  it('loadMigrations refuses such a file by name and statement, before anything runs; the folder is one fixed place', () => {
    const d = mkdtempSync(join(tmpdir(), 'bsx-mig-tx-'));
    try {
      copyFileSync(join(migrationsDir(), '0001_init.sql'), join(d, '0001_init.sql'));
      writeFileSync(join(d, '0002_split.sql'), 'CREATE TABLE a (x int);\nCOMMIT;\nCREATE TABLE b (x int);\n');
      assert.throws(() => loadMigrations(d), (e: unknown) => e instanceof MigrationError && /^Migration file 0002_split\.sql holds COMMIT, which a migration may not/.test(e.message));
      writeFileSync(join(d, '0002_split.sql'), 'CREATE INDEX CONCURRENTLY i ON traces (expires_at);\n');
      assert.throws(() => loadMigrations(d), (e: unknown) => e instanceof MigrationError && /holds CONCURRENTLY/.test(e.message));
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
    assert.equal(migrationsDir(), resolve(import.meta.dirname, '..', 'migrations'), 'two levels up from src/db, never a search');
  });

  it('the upload locks its principal FOR NO KEY UPDATE, never FOR UPDATE', () => {
    // FOR UPDATE would make every insert that names the principal by a foreign key (a statistics row, the terms update)
    // wait behind every upload of that principal: on PostgreSQL 15 such an insert was refused with 55P03 at a 300 ms lock
    // timeout. FOR NO KEY UPDATE still serializes the principal's uploads. PGlite runs one transaction at a time, so no
    // test there can see the difference: this one reads the statement.
    assert.match(SQL.PRINCIPAL_LOCK, /\bFOR NO KEY UPDATE$/);
    assert.ok(!/\bFOR UPDATE\b/.test(SQL.PRINCIPAL_LOCK.replace('FOR NO KEY UPDATE', '')));
  });

  it('the version sequence keeps CACHE 1, which CHECK (version >= gen) rests on', () => {
    const sql = readFileSync(join(import.meta.dirname, '..', 'migrations', '0001_init.sql'), 'utf8').replace(/--.*$/gm, '');
    const seq = /CREATE SEQUENCE trace_version_seq[^;]*;/.exec(sql);
    assert.ok(seq, 'the sequence is created in 0001');
    assert.ok(!/\bCACHE\b/i.test(sql), seq[0]);
    assert.ok(!/ALTER SEQUENCE/i.test(sql));
  });

  it('nothing past the PostgreSQL 15 baseline', () => {
    const later = /\bMERGE\b|\bJSON_TABLE\b|\bJSON_EXISTS\b|\bJSON_QUERY\b|\bJSON_VALUE\b|\buuidv7\b|\bANY_VALUE\b|RETURNING[^;]*\b(old|new)\./i;
    for (const [name, sql] of statements) assert.ok(!later.test(sql), name);
    const migration = readFileSync(join(import.meta.dirname, '..', 'migrations', '0001_init.sql'), 'utf8');
    assert.ok(!later.test(migration.replace(/--.*$/gm, '')));
  });
});
