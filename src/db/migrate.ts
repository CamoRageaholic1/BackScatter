/**
 * The migration runner (the backbone plan, section E): forward only, one transaction per file, each file recorded with its
 * sha256 in schema_migrations.
 *
 *  - The files are migrations/NNNN_name.sql, numbered 1, 2, 3 ... with no gap. The folder is found by walking up from this
 *    module, so it works from the source tree and from the build (the image copies it to dist/migrations).
 *  - Before anything is applied, every migration the database already has is checked against the files: one whose file
 *    changed (another checksum), or one this build has no file for (a database newer than the code), stops the run with a
 *    MigrationError that names the version and the file, never the SQL. Nothing is applied after a refusal.
 *  - Each step takes one advisory lock inside its transaction and looks again whether the step was applied meanwhile, so two
 *    instances starting at once apply each file once; a rerun applies nothing.
 *  - A file that fails rolls back entirely, and the ones after it are not tried.
 * The checksum is of the file's text with CRLF line ends read as LF, so a checkout on Windows is not a changed file.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.js';
import { MIGRATE_LOCK, MIGRATION_ONE, MIGRATION_RECORD, MIGRATIONS_APPLIED, MIGRATIONS_TABLE, MIGRATIONS_TABLE_EXISTS } from './sql.js';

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

/** The migrations folder: the nearest `migrations` with 0001_init.sql in it, walking up from this module. */
export function migrationsDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const cand = join(dir, 'migrations');
    if (existsSync(join(cand, '0001_init.sql'))) return cand;
    dir = dirname(dir);
  }
  throw new MigrationError('The migrations folder (migrations/0001_init.sql) was not found next to the service.');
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

/** Apply every pending migration, each in its own transaction. Returns the versions this call applied. */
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
      // Another instance may have applied it since the check above: then it must be the same file.
      const { rows } = await tx.query<{ checksum: string }>(MIGRATION_ONE, [m.version]);
      if (rows.length) {
        if (rows[0].checksum !== m.checksum) throw new MigrationError(`Migration ${m.version} (${m.name}) was applied meanwhile with another checksum.`);
        return false;
      }
      await tx.exec(m.sql);
      await tx.query(MIGRATION_RECORD, [m.version, m.name, m.checksum]);
      return true;
    });
    if (did) applied.push(m.version);
  }
  return { applied, current: files.length ? files[files.length - 1].version : 0 };
}
