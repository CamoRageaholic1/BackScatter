/**
 * The migration runner (the backbone plan, section E): forward only, one transaction per file, each file recorded with its
 * sha256 in schema_migrations.
 *
 *  - The files are migrations/NNNN_name.sql, numbered 1, 2, 3 ... with no gap. The folder is one fixed place two levels up
 *    from this module (migrationsDir), so it works from the source tree and from the build (the image copies it to dist/migrations).
 *  - Before anything is applied, every migration the database already has is checked against the files: one whose file
 *    changed (another checksum), or one this build has no file for (a database newer than the code), stops the run with a
 *    MigrationError that names the version and the file, never the SQL. Nothing is applied after a refusal.
 *  - Each step takes one advisory lock inside its transaction and looks again whether the step was applied meanwhile, so two
 *    instances starting at once apply each file once; a rerun applies nothing.
 *  - A file that fails rolls back entirely, and the ones after it are not tried.
 * The checksum is of the file's text with CRLF line ends read as LF, so a checkout on Windows is not a changed file.
 * A file holding a transaction statement or CONCURRENTLY is refused before anything runs (forbiddenStatement).
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';
import { MIGRATE_LOCK, MIGRATION_LOCK_WAIT, MIGRATION_ONE, MIGRATION_RECORD, MIGRATION_XACT, MIGRATIONS_APPLIED, MIGRATIONS_TABLE, MIGRATIONS_TABLE_EXISTS } from './sql.js';

export interface Migration {
  version: number;
  /** The file name, e.g. 0001_init.sql. */
  name: string;
  sql: string;
  checksum: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

const FILE_RE = /^(\d{4})_[a-z0-9_]{1,60}\.sql$/;

/**
 * The migrations folder: one fixed place, two levels up from this module. From the source tree (src/db/migrate.ts)
 * that is the repository's migrations/; from the build (dist/src/db/migrate.js) it is dist/migrations, where the image
 * copies it. Never a search: a stray migrations/ further up (/app, /) must not be taken for this build's.
 */
export function migrationsDir(): string {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
  if (!existsSync(join(dir, '0001_init.sql'))) {
    throw new MigrationError('The migrations folder was not found where this build keeps it (migrations/ next to src/, or dist/migrations next to dist/src/; the Docker image copies it there). Copy the repository\'s migrations/ folder to that place.');
  }
  return dir;
}

/** A character that continues an identifier: before a $ it makes the $ part of a name, not a dollar quote. */
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

/**
 * Statements a migration file must not hold. The runner runs each file inside its own transaction, holding the migration
 * lock: a BEGIN, COMMIT, ROLLBACK, END, ABORT, START TRANSACTION, SAVEPOINT, RELEASE or PREPARE TRANSACTION in the file
 * would end or split that transaction early (and drop the lock), so a later failure would leave the file half applied
 * and unrecorded; CONCURRENTLY cannot run in a transaction in CREATE INDEX, DROP INDEX, REINDEX and DETACH PARTITION.
 * REFRESH MATERIALIZED VIEW CONCURRENTLY can, and is allowed. Comments, quoted
 * strings (with backslash escapes in E'...' strings) and identifiers, and dollar-quoted bodies (a DO block's
 * BEGIN ... END) are not read. A dollar quote opens only at the start of a token: PostgreSQL allows $ inside an
 * identifier (a$x$), and that is not a quote. This is a guard against a mistake, read from the text; the runner also
 * checks the transaction id around each file.
 */
export function forbiddenStatement(sql: string): string | null {
  // Blank out what is not SQL keywords: comments, '...' and E'...' strings, "..." identifiers, $tag$...$tag$ bodies.
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
    } else if (two === '/*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out += ' ';
    } else if (c === "'" || c === '"') {
      // E'...' (or e'...'): a backslash escapes the next character, \' included. The E must be a token of its own.
      const escapes = c === "'" && /[Ee]/.test(sql[i - 1] ?? '') && !IDENT_CHAR.test(sql[i - 2] ?? '');
      i++;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') i += 2;
        else if (sql[i] === c && sql[i + 1] === c) i += 2;
        else if (sql[i] === c) break;
        else i++;
      }
      i++;
      out += ' x ';
    } else if (c === '$' && !IDENT_CHAR.test(sql[i - 1] ?? '') && /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.test(sql.slice(i))) {
      const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(sql.slice(i))![0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end < 0 ? sql.length : end + tag.length;
      out += ' x ';
    } else {
      out += c;
      i++;
    }
  }
  for (const stmt of out.split(';')) {
    const words = stmt.trim().split(/\s+/).map((w) => w.toUpperCase());
    const first = words[0] ?? '';
    if (['BEGIN', 'COMMIT', 'ROLLBACK', 'END', 'ABORT', 'SAVEPOINT', 'RELEASE'].includes(first)) return first;
    if (first === 'START' && words[1] === 'TRANSACTION') return 'START TRANSACTION';
    if (first === 'PREPARE' && words[1] === 'TRANSACTION') return 'PREPARE TRANSACTION';
    // The forms that cannot run in a transaction; REFRESH MATERIALIZED VIEW CONCURRENTLY
    // (which can) is not among them.
    const text = words.join(' ');
    const outside = /^(CREATE (UNIQUE )?INDEX|DROP INDEX|REINDEX)\b/.test(text) || /\bDETACH PARTITION\b/.test(text);
    if (outside && words.includes('CONCURRENTLY')) return 'CONCURRENTLY';
  }
  return null;
}

export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** The migration files in order. Throws when a name does not fit the pattern or the numbers have a gap or a repeat. */
export function loadMigrations(dir: string = migrationsDir()): Migration[] {
  const names = readdirSync(dir).filter((f) => f.endsWith('.sql'));
  const out: Migration[] = [];
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (!m) throw new MigrationError(`Migration file ${JSON.stringify(name)} is not named NNNN_name.sql (lower-case letters, digits and _).`);
    const sql = readFileSync(join(dir, name), 'utf8');
    const bad = forbiddenStatement(sql);
    if (bad) {
      throw new MigrationError(`Migration file ${name} holds ${bad}, which a migration may not: the runner runs each file in one transaction of its own, and ${bad === 'CONCURRENTLY' ? 'CONCURRENTLY cannot run inside a transaction' : 'a transaction statement in the file would end or split it, leaving the file half applied'}. Take it out (use a plain CREATE INDEX; one file is one transaction).`);
    }
    out.push({ version: Number(m[1]), name, sql, checksum: checksumOf(sql) });
  }
  out.sort((a, b) => a.version - b.version);
  out.forEach((mg, i) => {
    if (mg.version !== i + 1) throw new MigrationError(`Migration ${mg.name} is out of sequence: expected number ${i + 1}. Migrations are numbered 1, 2, 3 ... with no gap or repeat.`);
  });
  if (!out.length) throw new MigrationError('No migration files were found.');
  return out;
}

interface AppliedRow {
  version: number;
  name: string;
  checksum: string;
}

/** What the database has, against the files: refuses a changed file or a migration this build does not know. */
function compare(applied: AppliedRow[], files: Migration[]): Migration[] {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const a of applied) {
    const v = Number(a.version);
    const f = byVersion.get(v);
    if (!f) {
      throw new MigrationError(`The database has migration ${v} (${a.name}), which this build does not have: the database is newer than this build. Run a build that has it; migrations only go forward.`);
    }
    if (f.checksum !== a.checksum) {
      throw new MigrationError(`Migration ${v} (${f.name}) was changed after it was applied (its checksum differs from the one recorded). Applied migrations are never edited: restore the file and add a new migration instead.`);
    }
  }
  const done = new Set(applied.map((a) => Number(a.version)));
  return files.filter((f) => !done.has(f.version));
}

async function appliedRows(db: Db): Promise<AppliedRow[]> {
  const { rows } = await db.query<{ present: boolean }>(MIGRATIONS_TABLE_EXISTS);
  if (!rows[0]?.present) return [];
  return (await db.query<AppliedRow>(MIGRATIONS_APPLIED)).rows;
}

/** The migrations not applied yet, after checking the applied ones (DB_MIGRATE=check: refuse to start unless this is empty). */
export async function pendingMigrations(db: Db, files: Migration[] = loadMigrations()): Promise<Migration[]> {
  return compare(await appliedRows(db), files);
}

/**
 * How long a migration step waits for a lock on a table (lock_timeout, set in the step's transaction once the migration
 * lock is held, so a second runner still waits for the first). A DDL statement waiting on a lock makes every later query
 * on that table wait behind it, so the step fails (SQLSTATE 55P03) rather than stall the service; run it again when the
 * table is quieter. 3 s, below the default DB_STATEMENT_TIMEOUT_MS (5 s): a request queued behind the waiting step is let
 * go before its own limit would answer it 503.
 */
export const MIGRATE_LOCK_TIMEOUT_MS = 3_000;

/**
 * Apply every pending migration, each in its own transaction. Returns the versions this call applied. Give it a pool
 * opened for migrations (openPgDb(..., 'migrate')): the service's pool stops any statement after DB_STATEMENT_TIMEOUT_MS.
 */
export async function migrate(db: Db, files: Migration[] = loadMigrations()): Promise<{ applied: number[]; current: number }> {
  await db.transaction(async (tx) => {
    await tx.query(MIGRATE_LOCK);
    await tx.exec(MIGRATIONS_TABLE);
  });
  const pending = compare(await appliedRows(db), files);
  const applied: number[] = [];
  for (const m of pending) {
    const did = await db.transaction(async (tx) => {
      await tx.query(MIGRATE_LOCK);
      await tx.query(MIGRATION_LOCK_WAIT, [`${MIGRATE_LOCK_TIMEOUT_MS}ms`]);
      // Another instance may have applied it since the check above: then it must be the same file.
      const { rows } = await tx.query<{ checksum: string }>(MIGRATION_ONE, [m.version]);
      if (rows.length) {
        if (rows[0].checksum !== m.checksum) throw new MigrationError(`Migration ${m.version} (${m.name}) was applied meanwhile with another checksum.`);
        return false;
      }
      // The transaction id before and after the file: a file that ended the runner's transaction (a COMMIT the text check
      // missed) is not recorded but stops the run, naming the file. That cannot undo what was committed; it makes it loud.
      const before = (await tx.query<{ xid: string }>(MIGRATION_XACT)).rows[0]?.xid;
      await tx.exec(m.sql);
      const after = (await tx.query<{ xid: string }>(MIGRATION_XACT)).rows[0]?.xid;
      if (!before || before !== after) {
        throw new MigrationError(`Migration ${m.version} (${m.name}) ended its transaction while it ran (a COMMIT, ROLLBACK or BEGIN in the file): part of it may be applied, and it is not recorded. Look at the database by hand, take the statement out of the file, then run the migrations again.`);
      }
      await tx.query(MIGRATION_RECORD, [m.version, m.name, m.checksum]);
      return true;
    });
    if (did) applied.push(m.version);
  }
  return { applied, current: files.length ? files[files.length - 1].version : 0 };
}
