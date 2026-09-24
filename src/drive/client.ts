/**
 * Google Drive v3, read-only: file metadata, folder listing, name search and download. Nothing is written
 * to Drive. Every file and folder is checked against the configured folders / shared drives (the file,
 * or one of its ancestors, must be one of them) before it is listed or read, whatever the token could see.
 *
 * Calls (Drive API v3, all GET, `supportsAllDrives=true`):
 *   /drive/v3/files/{id}?fields=...           metadata (parents, driveId, size, mimeType, shortcut target)
 *   /drive/v3/files/{id}?alt=media            content, read as a stream with a byte limit
 *   /drive/v3/files?q=...&corpora=allDrives   listing a folder, searching by name
 *   /drive/v3/drives/{id}?fields=id,name      a shared drive's name
 */
import type { DriveSettings } from '../config.js';
import { cleanText } from '../tools/sanitize.js';
import { redactAll, tokenSourceFor, type AuthOptions, type TokenSource } from './auth.js';
import { DRIVE_ID_RE, qString } from './refs.js';

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,parents,driveId,trashed,md5Checksum,shortcutDetails(targetId,targetMimeType)';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: number | null;
  modifiedTime: string | null;
  parents: string[];
  driveId: string | null;
  trashed: boolean;
  md5: string | null;
  shortcutTarget: { id: string; mimeType: string } | null;
}

export class DriveError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'DriveError';
  }
}

export interface DriveClientOptions extends AuthOptions {
  sleep?: (ms: number) => Promise<void>;
  tokenSource?: TokenSource;
}

function toFile(j: any): DriveFile {
  const sc = j?.shortcutDetails;
  return {
    id: String(j?.id ?? ''),
    name: cleanText(j?.name ?? '', 200) || '(no name)',
    mimeType: String(j?.mimeType ?? ''),
    size: j?.size !== undefined && j?.size !== null && Number.isFinite(Number(j.size)) ? Number(j.size) : null,
    modifiedTime: typeof j?.modifiedTime === 'string' ? j.modifiedTime : null,
    parents: Array.isArray(j?.parents) ? j.parents.map(String) : [],
    driveId: typeof j?.driveId === 'string' ? j.driveId : null,
    trashed: j?.trashed === true,
    md5: typeof j?.md5Checksum === 'string' ? j.md5Checksum : null,
    shortcutTarget: sc && typeof sc.targetId === 'string' ? { id: sc.targetId, mimeType: String(sc.targetMimeType ?? '') } : null,
  };
}

export class DriveClient {
  readonly auth: TokenSource;
  private meta = new Map<string, { at: number; f: DriveFile }>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(readonly s: DriveSettings, private readonly o: DriveClientOptions = {}) {
    this.auth = o.tokenSource ?? tokenSourceFor(s, o);
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  }

  private redact(m: string): string {
    return redactAll(m, this.auth.secrets());
  }

  /** One GET with bearer auth, a timeout, retries on 429 / 5xx and one token refresh on 401. */
  private async get(path: string, q: Record<string, string>, as: 'json' | 'bytes', maxBytes = 8 * 1024 * 1024): Promise<any> {
    const url = new URL(this.s.apiBase + path);
    for (const [k, v] of Object.entries({ ...q, supportsAllDrives: 'true' })) url.searchParams.set(k, v);
    const f = this.o.fetchImpl ?? fetch;
    let refreshed = false;
    for (let attempt = 1; ; attempt++) {
      const token = await this.auth.token();
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), this.o.timeoutMs ?? 60_000);
      let res: Response;
      try {
        res = await f(url, { headers: { authorization: `Bearer ${token}`, accept: as === 'json' ? 'application/json' : '*/*' }, signal: ac.signal, redirect: 'follow' });
      } catch (e) {
        clearTimeout(timer);
        if (attempt < 3) {
          await this.sleep(500 * 2 ** attempt);
          continue;
        }
        throw new DriveError(this.redact(`Google Drive request failed: ${(e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message}`), 502, 'drive_unreachable');
      }
      try {
        if (res.status === 401 && !refreshed) {
          refreshed = true;
          this.auth.reset();
          await res.body?.cancel().catch(() => undefined);
          continue;
        }
        if ((res.status === 429 || res.status >= 500) && attempt < 4) {
          const ra = Number(res.headers.get('retry-after'));
          await res.body?.cancel().catch(() => undefined);
          await this.sleep(Math.min(30_000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 500 * 2 ** attempt));
          continue;
        }
        if (!res.ok) {
          let why = '';
          try {
            const j = JSON.parse((await res.text()).slice(0, 4000));
            why = cleanText(j?.error?.message ?? '', 160);
          } catch {
            /* no JSON body */
          }
          const code = res.status === 404 ? 'drive_not_found' : res.status === 403 ? 'drive_forbidden' : 'drive_error';
          const hint = res.status === 404 ? ' (not found, or not shared with this account)' : '';
          throw new DriveError(this.redact(`Google Drive: HTTP ${res.status}${hint}${why ? `: ${why}` : ''}`), res.status === 404 ? 404 : res.status === 403 ? 403 : 502, code);
        }
        if (as === 'json') return JSON.parse(await readCapped(res, 16 * 1024 * 1024));
        return await readBytes(res, maxBytes);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /** File or folder metadata (cached for five minutes). */
  async file(id: string): Promise<DriveFile> {
    if (!DRIVE_ID_RE.test(id)) throw new DriveError('Not a Google Drive id.', 400, 'invalid_drive_id');
    const hit = this.meta.get(id);
    if (hit && this.now() - hit.at < 300_000) return hit.f;
    const f = toFile(await this.get(`/drive/v3/files/${id}`, { fields: FILE_FIELDS }, 'json'));
    this.meta.set(id, { at: this.now(), f });
    return f;
  }

  /** The configured root (folder or shared drive) that holds this item, or null. Walks up at most 32 levels. */
  async rootOf(f: DriveFile): Promise<string | null> {
    const folders = new Set(this.s.folderIds);
    const drives = new Set(this.s.driveIds);
    if (folders.has(f.id) || drives.has(f.id)) return f.id;
    if (f.driveId && drives.has(f.driveId)) return f.driveId;
    let level = f.parents;
    const seen = new Set<string>([f.id]);
    for (let depth = 0; depth < 32 && level.length; depth++) {
      const next: string[] = [];
      for (const p of level) {
        if (folders.has(p) || drives.has(p)) return p;
        if (seen.has(p) || seen.size > 200) continue;
        seen.add(p);
        let pf: DriveFile;
        try {
          pf = await this.file(p);
        } catch (e) {
          // a parent the account cannot see is not a way in
          if (e instanceof DriveError && (e.status === 404 || e.status === 403)) continue;
          throw e;
        }
        if (pf.driveId && drives.has(pf.driveId)) return pf.driveId;
        next.push(...pf.parents);
      }
      level = next;
    }
    return null;
  }

  /** Metadata of an item inside the configured roots (a shortcut resolves to its target, which must be inside too). */
  async allowed(id: string): Promise<{ file: DriveFile; root: string; via?: DriveFile }> {
    let f = await this.file(id);
    let via: DriveFile | undefined;
    if (f.mimeType === SHORTCUT_MIME && f.shortcutTarget) {
      via = f;
      f = await this.file(f.shortcutTarget.id);
    }
    const root = await this.rootOf(f);
    if (!root) throw new DriveError(`"${f.name}" is not in the Drive folders this service reads (GDRIVE_FOLDER_IDS / GDRIVE_DRIVE_IDS).`, 403, 'drive_outside_folders');
    if (f.trashed) throw new DriveError(`"${f.name}" is in the Drive trash.`, 404, 'drive_trashed');
    return { file: f, root, ...(via ? { via } : {}) };
  }

  /** A folder's subfolders and files (newest first), one page. */
  async list(folderId: string, pageToken?: string): Promise<{ folder: DriveFile; items: DriveFile[]; hidden: number; nextPageToken: string | null }> {
    const { file: folder } = await this.allowed(folderId);
    const isDriveRoot = this.s.driveIds.includes(folder.id);
    if (folder.mimeType !== FOLDER_MIME && !isDriveRoot) throw new DriveError(`"${folder.name}" is a file, not a folder.`, 400, 'drive_not_folder');
    const q: Record<string, string> = {
      q: `${qString(folder.id)} in parents and trashed = false`,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      pageSize: '200',
      orderBy: 'folder,modifiedTime desc,name',
      includeItemsFromAllDrives: 'true',
      corpora: folder.driveId ? 'drive' : 'allDrives',
      ...(folder.driveId ? { driveId: folder.driveId } : {}),
    };
    if (pageToken) {
      if (!/^[A-Za-z0-9_\-~.=+/]{1,2048}$/.test(pageToken)) throw new DriveError('Bad page token.', 400, 'invalid_page_token');
      q.pageToken = pageToken;
    }
    const j = await this.get('/drive/v3/files', q, 'json');
    const raw = (Array.isArray(j?.files) ? j.files : []).map(toFile);
    for (const it of raw) this.meta.set(it.id, { at: this.now(), f: it });
    const { items, hidden } = await this.resolveShortcuts(raw);
    return { folder, items, hidden, nextPageToken: typeof j?.nextPageToken === 'string' ? j.nextPageToken : null };
  }

  /**
   * Shortcuts replaced by their targets, kept only when the target is inside the roots too (a shortcut in an
   * allowed folder must not become a way to read, or even see, a file outside them). Duplicates dropped.
   */
  async resolveShortcuts(items: DriveFile[]): Promise<{ items: DriveFile[]; hidden: number }> {
    const out: DriveFile[] = [];
    const seen = new Set<string>();
    let hidden = 0;
    for (const it of items) {
      let f = it;
      if (it.mimeType === SHORTCUT_MIME) {
        if (!it.shortcutTarget) {
          hidden++;
          continue;
        }
        try {
          const t = await this.file(it.shortcutTarget.id);
          if (!(await this.rootOf(t)) || t.trashed) {
            hidden++;
            continue;
          }
          f = { ...t, name: t.name };
        } catch (e) {
          if (e instanceof DriveError && (e.status === 404 || e.status === 403)) {
            hidden++;
            continue;
          }
          throw e;
        }
      }
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      out.push(f);
    }
    return { items: out, hidden };
  }

  /** Files whose name starts a word with `text` (Drive's name search), kept only when inside the roots. */
  async search(text: string, limit = 50): Promise<DriveFile[]> {
    const t = cleanText(text, 80);
    if (!t) return [];
    const j = await this.get('/drive/v3/files', {
      q: `name contains ${qString(t)} and trashed = false and mimeType != ${qString(FOLDER_MIME)}`,
      fields: `files(${FILE_FIELDS})`,
      pageSize: '100',
      orderBy: 'modifiedTime desc',
      includeItemsFromAllDrives: 'true',
      corpora: 'allDrives',
    }, 'json');
    const inRoots: DriveFile[] = [];
    for (const f of (Array.isArray(j?.files) ? j.files : []).map(toFile)) {
      this.meta.set(f.id, { at: this.now(), f });
      if (inRoots.length >= limit) break;
      if (await this.rootOf(f)) inRoots.push(f);
    }
    return (await this.resolveShortcuts(inRoots)).items;
  }

  /** The configured roots with their names (a root the account cannot see is reported, not hidden). */
  async roots(): Promise<Array<{ id: string; name: string; kind: 'folder' | 'shared_drive'; error?: string }>> {
    const out: Array<{ id: string; name: string; kind: 'folder' | 'shared_drive'; error?: string }> = [];
    for (const id of this.s.folderIds) {
      try {
        out.push({ id, name: (await this.file(id)).name, kind: 'folder' });
      } catch (e) {
        out.push({ id, name: id, kind: 'folder', error: (e as Error).message });
      }
    }
    for (const id of this.s.driveIds) {
      try {
        const j = await this.get(`/drive/v3/drives/${id}`, { fields: 'id,name' }, 'json');
        out.push({ id, name: cleanText(j?.name ?? id, 120) || id, kind: 'shared_drive' });
      } catch (e) {
        out.push({ id, name: id, kind: 'shared_drive', error: (e as Error).message });
      }
    }
    return out;
  }

  /** File content, refused past maxBytes (checked on the metadata size first, then while streaming). */
  async download(f: DriveFile, maxBytes: number): Promise<Uint8Array> {
    if (f.size !== null && f.size > maxBytes) throw new DriveError(`"${f.name}" is ${Math.ceil(f.size / 1048576)} MB; the limit is ${Math.floor(maxBytes / 1048576)} MB.`, 413, 'payload_too_large');
    return this.get(`/drive/v3/files/${f.id}`, { alt: 'media' }, 'bytes', maxBytes);
  }
}

async function readBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new DriveError(`The file is over the ${Math.floor(maxBytes / 1048576)} MB limit.`, 413, 'payload_too_large');
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new DriveError(`The file is over the ${Math.floor(maxBytes / 1048576)} MB limit.`, 413, 'payload_too_large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBytes(res, maxBytes));
}
