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
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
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
    assert.ok(onTraces.length >= 14, onTraces.map((s) => s[0]).join(', '));
    for (const [name, sql] of onTraces) {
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
      assert.ok(/WHERE org_id = \$1 AND sha256 = \$2/.test(sql) || /INSERT INTO blobs \(org_id, sha256,/.test(sql), name);
    }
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
