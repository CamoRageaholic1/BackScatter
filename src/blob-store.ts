/**
 * Where a stored trace's file bytes are kept when there is a database (the backbone plan, sections B, E and G): blob
 * storage keyed by organization and SHA-256. The database keeps how many traces use each blob (blobs.refs); this module
 * only stores, reads and removes bytes.
 *
 * Nothing a caller supplies chooses a path. `put` takes the bytes and works out their SHA-256 itself; `get`, `has` and
 * `delete` take a digest that must be exactly 64 lower-case hex characters; the organization must be a lower-case UUID
 * (orgs.id). A path is built from those two alone, and the result is checked to be inside the root before anything
 * touches it. A file name, a trace id, a person or a key never reaches this module.
 *
 * No link is followed below the root. The organization folder and the prefix folder must each be a plain folder (lstat,
 * one level at a time, and created one level at a time); a link there is refused with BlobLayoutError by every method,
 * before anything is read, created or removed. A blob that is a link is not read (it reads as damaged), and a delete
 * removes the link, never what it points at. The root itself may be a link (a mounted volume often is). What this does
 * not stop: someone who can already write inside the root swapping a folder for a link between the check and the use.
 *
 * Reads are checked: bytes that do not hash to the digest they are stored under are treated as not there (and said once
 * in the log, digest prefix only), never handed out.
 *
 * Today one driver: FolderBlobStore (BLOB_DIR; files 0600 in folders 0700, written to a temporary name, flushed, then
 * renamed into place, so a crash leaves the old file or the new one, and at worst a temporary file that
 * removeStaleTemp clears at the next start). An S3 driver is a later step (the plan's I11).
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsc, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

export interface BlobStore {
  /**
   * Store these bytes for the organization: nothing is written when an intact copy is there (a plain file whose bytes hash
   * to the digest); otherwise they are written whole to a temporary name, synced and renamed. Returns their SHA-256.
   */
  put(orgId: string, bytes: Uint8Array): Promise<string>;
  /** The bytes stored under this digest, checked against it; null when there are none or they are damaged. */
  get(orgId: string, sha256: string): Promise<Uint8Array | null>;
  /** Is a plain file of this size there under this digest? A cheap check (no read, no hash). */
  has(orgId: string, sha256: string, size: number): Promise<boolean>;
  /** Remove the bytes stored under this digest. False when there were none. */
  delete(orgId: string, sha256: string): Promise<boolean>;
  /**
   * The digests stored for the organization in digest order, after `after` (null: from the first), at most `limit`, each
   * with its file's modification time (the retention sweep's look for files no trace uses). Plain files with a digest
   * name only: temporary files, links and anything else are not listed.
   */
  list(orgId: string, after: string | null, limit: number): Promise<StoredBlob[]>;
}

export interface StoredBlob {
  sha256: string;
  /** The file's modification time (ms since the epoch, the file system's clock). */
  mtimeMs: number;
}

/** A blob key that is not one: a caller bug or a hostile value, refused before any path is built. */
export class BlobKeyError extends Error {
  constructor(what: 'organization' | 'digest') {
    super(`blob store: invalid ${what}`);
    this.name = 'BlobKeyError';
  }
}

/** A folder under the root that is not a plain folder (a link, a file): refused, nothing touched through it. */
export class BlobLayoutError extends Error {
  constructor() {
    super('blob store: a folder under the root is not a plain folder');
    this.name = 'BlobLayoutError';
  }
}

const ORG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
/** A prefix folder: the digest's first two hex characters. */
const PREFIX_RE = /^[a-f0-9]{2}$/;
/** A temporary file of an unfinished write: <digest>.<16 hex>.tmp. */
const TMP_RE = /^[a-f0-9]{64}\.[a-f0-9]{16}\.tmp$/;
/** A temporary file older than this belongs to no write still running. */
export const STALE_TEMP_MS = 10 * 60_000;

export function isBlobOrg(v: unknown): v is string {
  return typeof v === 'string' && ORG_RE.test(v);
}

export function isSha256(v: unknown): v is string {
  return typeof v === 'string' && SHA_RE.test(v);
}

/** A write that failed for want of room: no space left on the device (ENOSPC), or a disk quota reached (EDQUOT). */
export function isStorageFull(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return code === 'ENOSPC' || code === 'EDQUOT';
}

export function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface FolderBlobOptions {
  /** The folder (absolute) the blobs live under. Created 0700 when missing. It may itself be a link. */
  root: string;
  /** Largest file read back (a larger one is damaged, not ours). Default 512 MB. */
  maxBytes?: number;
  /** Where the store's warnings go (the service's logger). Default: console.warn. A digest prefix at most, never bytes. */
  warn?: (msg: string) => void;
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export class FolderBlobStore implements BlobStore {
  private readonly root: string;
  private readonly maxBytes: number;
  private readonly warned = new Set<string>();
  private readonly warn: (msg: string) => void;
  /** How many times put wrote a file (the tests count them). */
  writes = 0;

  constructor(opts: FolderBlobOptions) {
    if (!isAbsolute(opts.root)) throw new Error('blob store: the root must be an absolute path');
    this.root = resolve(opts.root);
    this.maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
    this.warn = opts.warn ?? ((m) => console.warn(m));
  }

  /** The store, with the temporary files that a crash left behind removed: what a service does at startup. */
  static async open(opts: FolderBlobOptions): Promise<FolderBlobStore> {
    const s = new FolderBlobStore(opts);
    await mkdir(s.root, { recursive: true, mode: 0o700 });
    await s.removeStaleTemp();
    return s;
  }

  /** <root>/<org>/<first two hex>/<digest>, from validated parts only, and checked to be under the root. */
  private pathOf(orgId: string, sha256: string): { org: string; dir: string; file: string } {
    if (!isBlobOrg(orgId)) throw new BlobKeyError('organization');
    if (!isSha256(sha256)) throw new BlobKeyError('digest');
    const org = join(this.root, orgId);
    const dir = join(org, sha256.slice(0, 2));
    const file = join(dir, sha256);
    // Cannot fail with the two patterns above; checked anyway, so a later change to them cannot open a way out.
    if (!file.startsWith(this.root + sep) || resolve(file) !== file) throw new BlobKeyError('digest');
    return { org, dir, file };
  }

  /**
   * The organization folder and the prefix folder, each a plain folder: true when both are there, false when one is
   * missing (and `create` is false). With `create`, a missing one is made (0700), one level at a time, and checked again.
   */
  private async folders(p: { org: string; dir: string }, create: boolean): Promise<boolean> {
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const d of [p.org, p.dir]) {
      let st = await lstatOrNull(d);
      if (!st && create) {
        try {
          await mkdir(d, { mode: 0o700 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
        st = await lstatOrNull(d);
      }
      if (!st) return false;
      if (!st.isDirectory()) throw new BlobLayoutError();
    }
    return true;
  }

  async put(orgId: string, bytes: Uint8Array): Promise<string> {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('blob store: nothing to store');
    const sha256 = sha256Of(bytes);
    const p = this.pathOf(orgId, sha256);
    await this.folders(p, true);
    // Read and hashed, not only measured: a damaged file of the right size would otherwise never be rewritten, since the
    // next upload of those bytes would skip it. Skipping the write when the copy is intact is what keeps uploads of bytes
    // already stored cheap (no write, sync and rename each time, which also queued every other file call behind them).
    if (await this.intact(p.file, sha256, bytes.byteLength)) return sha256;
    await writeAtomic(p.file, bytes);
    this.writes++;
    this.warned.delete(p.file);
    return sha256;
  }

  /** A plain file of this size whose bytes hash to the digest. */
  private async intact(file: string, sha256: string, size: number): Promise<boolean> {
    const st = await lstatOrNull(file);
    if (!st || !st.isFile() || st.size !== size) return false;
    try {
      return sha256Of(new Uint8Array(await readFile(file))) === sha256;
    } catch {
      return false;
    }
  }

  async get(orgId: string, sha256: string): Promise<Uint8Array | null> {
    const p = this.pathOf(orgId, sha256);
    if (!(await this.folders(p, false))) return null;
    const st = await lstatOrNull(p.file);
    if (!st) return null;
    if (!st.isFile() || st.size === 0 || st.size > this.maxBytes) return this.damaged(p.file, sha256);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(p.file));
    } catch {
      return null;
    }
    return sha256Of(bytes) === sha256 ? bytes : this.damaged(p.file, sha256);
  }

  async has(orgId: string, sha256: string, size: number): Promise<boolean> {
    const p = this.pathOf(orgId, sha256);
    if (!(await this.folders(p, false))) return false;
    const st = await lstatOrNull(p.file);
    return !!st && st.isFile() && st.size === size;
  }

  async delete(orgId: string, sha256: string): Promise<boolean> {
    const p = this.pathOf(orgId, sha256);
    if (!(await this.folders(p, false))) return false;
    if (!(await lstatOrNull(p.file))) return false;
    // rm on a link removes the link itself, never its target.
    await rm(p.file, { force: true });
    this.warned.delete(p.file);
    return true;
  }

  /**
   * The organization folder must be a plain folder (BlobLayoutError otherwise, as everywhere). A prefix folder that is not
   * one (a link, a file) is skipped, never followed: the sweep that calls this goes on past it.
   */
  async list(orgId: string, after: string | null, limit: number): Promise<StoredBlob[]> {
    if (!isBlobOrg(orgId)) throw new BlobKeyError('organization');
    if (after !== null && !isSha256(after)) throw new BlobKeyError('digest');
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('blob store: the list limit must be a positive whole number');
    const org = join(this.root, orgId);
    const st = await lstatOrNull(org);
    if (!st) return [];
    if (!st.isDirectory()) throw new BlobLayoutError();
    const from = after ? after.slice(0, 2) : '';
    const prefixes = (await readdir(org)).filter((p) => PREFIX_RE.test(p) && p >= from).sort();
    const out: StoredBlob[] = [];
    for (const pre of prefixes) {
      const dir = join(org, pre);
      if (!(await lstatOrNull(dir))?.isDirectory()) continue;
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const n of names.filter((x) => SHA_RE.test(x) && x.startsWith(pre) && (!after || x > after)).sort()) {
        const fst = await lstatOrNull(join(dir, n));
        if (!fst?.isFile()) continue;
        out.push({ sha256: n, mtimeMs: fst.mtimeMs });
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  /**
   * Remove the temporary files of writes that never finished (a crash between open and rename), older than `maxAgeMs`.
   * Only plain folders are walked, only <digest>.<hex>.tmp names are removed. Returns how many.
   */
  async removeStaleTemp(maxAgeMs: number = STALE_TEMP_MS, now: number = Date.now()): Promise<number> {
    let n = 0;
    const plainDirs = async (d: string): Promise<string[]> => {
      let names: string[] = [];
      try {
        names = await readdir(d);
      } catch {
        return [];
      }
      const out: string[] = [];
      for (const f of names) {
        const st = await lstatOrNull(join(d, f));
        if (st?.isDirectory()) out.push(join(d, f));
      }
      return out;
    };
    for (const org of await plainDirs(this.root)) {
      if (!ORG_RE.test(org.slice(this.root.length + 1))) continue;
      for (const dir of await plainDirs(org)) {
        let names: string[] = [];
        try {
          names = await readdir(dir);
        } catch {
          continue;
        }
        for (const f of names) {
          if (!TMP_RE.test(f)) continue;
          const st = await lstatOrNull(join(dir, f));
          if (st?.isFile() && st.mtimeMs + maxAgeMs <= now) {
            await rm(join(dir, f), { force: true });
            n++;
          }
        }
      }
    }
    return n;
  }

  private damaged(file: string, sha256: string): null {
    if (!this.warned.has(file) && this.warned.size < 1000) {
      this.warned.add(file);
      // The digest's first 12 characters only: enough to find the file, nothing of what is in it.
      this.warn(`blob store: the stored file ${sha256.slice(0, 12)}... is damaged (wrong size or content); it reads as missing`);
    }
    return null;
  }
}

/** Write to a temporary name beside the target, flush it, set 0600, rename it into place, then flush the folder. */
async function writeAtomic(path: string, data: Uint8Array): Promise<void> {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const fh = await open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
  try {
    let off = 0;
    while (off < data.byteLength) off += (await fh.write(data, off, data.byteLength - off)).bytesWritten;
    try {
      await fh.chmod(0o600);
    } catch {
      /* best effort on filesystems without modes */
    }
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    await rm(tmp, { force: true });
    throw err;
  }
  await fh.close();
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  try {
    const d = await open(join(path, '..'), 'r');
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } catch {
    /* a folder cannot be flushed on every platform; the rename is already atomic */
  }
}
