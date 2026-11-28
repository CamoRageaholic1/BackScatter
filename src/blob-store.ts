/**
 * Where a stored trace's file bytes are kept when there is a database (the backbone plan, sections B, E and G): blob
 * storage keyed by organization and SHA-256. The database keeps how many traces use each blob (blobs.refs); this module
 * only stores, reads and removes bytes.
 *
 * Nothing a caller supplies chooses a path. `put` takes the bytes and works out their SHA-256 itself; `get` and `delete`
 * take a digest that must be exactly 64 lower-case hex characters; the organization must be a lower-case UUID (orgs.id).
 * A path is built from those two alone, and the result is checked to be inside the root before anything touches it. A
 * file name, a trace id, a person or a key never reaches this module.
 *
 * Reads are checked: bytes that do not hash to the digest they are stored under are treated as not there (and said once
 * in the log, digest prefix only), never handed out.
 *
 * Today one driver: FolderBlobStore (BLOB_DIR; files 0600 in folders 0700, written to a temporary name, flushed, then
 * renamed into place, so a crash leaves the old file or the new one). An S3 driver is a later step (the plan's I11).
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

export interface BlobStore {
  /** Store these bytes for the organization (a no-op when an intact copy is already there). Returns their SHA-256. */
  put(orgId: string, bytes: Uint8Array): Promise<string>;
  /** The bytes stored under this digest, checked against it; null when there are none or they are damaged. */
  get(orgId: string, sha256: string): Promise<Uint8Array | null>;
  /** Remove the bytes stored under this digest. False when there were none. */
  delete(orgId: string, sha256: string): Promise<boolean>;
}

/** A blob key that is not one: a caller bug or a hostile value, refused before any path is built. */
export class BlobKeyError extends Error {
  constructor(what: 'organization' | 'digest') {
    super(`blob store: invalid ${what}`);
    this.name = 'BlobKeyError';
  }
}

const ORG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[a-f0-9]{64}$/;

export function isBlobOrg(v: unknown): v is string {
  return typeof v === 'string' && ORG_RE.test(v);
}

export function isSha256(v: unknown): v is string {
  return typeof v === 'string' && SHA_RE.test(v);
}

export function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface FolderBlobOptions {
  /** The folder (absolute) the blobs live under. Created 0700 when missing. */
  root: string;
  /** Largest file read back (a larger one is damaged, not ours). Default 512 MB. */
  maxBytes?: number;
}

export class FolderBlobStore implements BlobStore {
  private readonly root: string;
  private readonly maxBytes: number;
  private readonly warned = new Set<string>();

  constructor(opts: FolderBlobOptions) {
    if (!isAbsolute(opts.root)) throw new Error('blob store: the root must be an absolute path');
    this.root = resolve(opts.root);
    this.maxBytes = opts.maxBytes ?? 512 * 1024 * 1024;
  }

  /** <root>/<org>/<first two hex>/<digest>, from validated parts only, and checked to be under the root. */
  private pathOf(orgId: string, sha256: string): { dir: string; file: string } {
    if (!isBlobOrg(orgId)) throw new BlobKeyError('organization');
    if (!isSha256(sha256)) throw new BlobKeyError('digest');
    const dir = join(this.root, orgId, sha256.slice(0, 2));
    const file = join(dir, sha256);
    // Cannot fail with the two patterns above; checked anyway, so a later change to them cannot open a way out.
    if (!file.startsWith(this.root + sep) || resolve(file) !== file) throw new BlobKeyError('digest');
    return { dir, file };
  }

  async put(orgId: string, bytes: Uint8Array): Promise<string> {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error('blob store: nothing to store');
    const sha256 = sha256Of(bytes);
    const { dir, file } = this.pathOf(orgId, sha256);
    if (await this.intact(file, sha256, bytes.byteLength)) return sha256;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // The two folders under the root must be folders, not links somewhere else.
    for (const d of [join(this.root, orgId), dir]) {
      if (!(await lstat(d)).isDirectory()) throw new Error('blob store: a folder under the root is not a plain folder');
    }
    await writeAtomic(file, bytes);
    this.warned.delete(file);
    return sha256;
  }

  async get(orgId: string, sha256: string): Promise<Uint8Array | null> {
    const { file } = this.pathOf(orgId, sha256);
    let size: number;
    try {
      const st = await stat(file);
      if (!st.isFile()) return this.damaged(file, sha256);
      size = st.size;
    } catch {
      return null;
    }
    if (size === 0 || size > this.maxBytes) return this.damaged(file, sha256);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(file));
    } catch {
      return null;
    }
    return sha256Of(bytes) === sha256 ? bytes : this.damaged(file, sha256);
  }

  async delete(orgId: string, sha256: string): Promise<boolean> {
    const { file } = this.pathOf(orgId, sha256);
    try {
      await stat(file);
    } catch {
      return false;
    }
    await rm(file, { force: true });
    this.warned.delete(file);
    return true;
  }

  /** Is the file there, of this size, and does it hash to its name? */
  private async intact(file: string, sha256: string, size: number): Promise<boolean> {
    try {
      const st = await stat(file);
      if (!st.isFile() || st.size !== size) return false;
      return sha256Of(new Uint8Array(await readFile(file))) === sha256;
    } catch {
      return false;
    }
  }

  private damaged(file: string, sha256: string): null {
    if (!this.warned.has(file) && this.warned.size < 1000) {
      this.warned.add(file);
      // The digest's first 12 characters only: enough to find the file, nothing of what is in it.
      console.warn(`blob store: the stored file ${sha256.slice(0, 12)}... is damaged (wrong size or content); it reads as missing`);
    }
    return null;
  }
}

/** Write to a temporary name beside the target, flush it, set 0600, rename it into place, then flush the folder. */
async function writeAtomic(path: string, data: Uint8Array): Promise<void> {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  const fh = await open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL, 0o600);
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
