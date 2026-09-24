/**
 * Google Drive as a read-only source of .sor files (and, for the CLI, GIS exports), limited to the folders
 * and shared drives in GDRIVE_FOLDER_IDS / GDRIVE_DRIVE_IDS. Files are read into memory and analyzed like
 * an upload; nothing is written to Drive and nothing is saved to disk unless PERSIST_DIR is set.
 */
import type { Config, DriveSettings } from '../config.js';
import { analyzeBytes, ServiceError } from '../tools/service.js';
import { cleanFileName, cleanText } from '../tools/sanitize.js';
import type { ServiceCtx } from '../tools/types.js';
import { DriveAuthError } from './auth.js';
import { DriveClient, DriveError, FOLDER_MIME, type DriveClientOptions, type DriveFile } from './client.js';
import { parseDriveRef } from './refs.js';

export { parseDriveRef } from './refs.js';

const clients = new WeakMap<DriveSettings, DriveClient>();
let testOptions: DriveClientOptions | undefined;

/** Test hook: options (fake clock, fetch) for clients built after this call. */
export function setDriveClientOptions(o: DriveClientOptions | undefined): void {
  testOptions = o;
}

export function driveReady(s: DriveSettings): { ready: boolean; status: string } {
  if (s.mode === 'off') return { ready: false, status: 'Google Drive is off: set GDRIVE_SERVICE_ACCOUNT_FILE, or GDRIVE_OAUTH_CLIENT_FILE + GDRIVE_TOKEN_FILE (see docs/google-drive.md).' };
  if (!s.folderIds.length && !s.driveIds.length) return { ready: false, status: 'Google Drive: set GDRIVE_FOLDER_IDS and/or GDRIVE_DRIVE_IDS to the folders this service may read (nothing outside them is listed or read).' };
  return { ready: true, status: `Google Drive (${s.mode === 'service_account' ? 'service account' : 'OAuth login'}), read-only, ${s.folderIds.length} folder${s.folderIds.length === 1 ? '' : 's'} and ${s.driveIds.length} shared drive${s.driveIds.length === 1 ? '' : 's'}.` };
}

/** The Drive client for this configuration, or a ServiceError saying what is missing. */
export function driveFor(config: Config): DriveClient {
  const s = config.drive;
  const r = driveReady(s);
  if (!r.ready) throw new ServiceError(503, 'drive_not_configured', r.status);
  let c = clients.get(s);
  if (!c) {
    try {
      c = new DriveClient(s, testOptions);
    } catch (e) {
      if (e instanceof DriveAuthError) throw new ServiceError(503, 'drive_auth', e.message);
      throw e;
    }
    clients.set(s, c);
  }
  return c;
}

/** Drive and auth errors as service errors (clean messages, the right status). */
export function asServiceError(e: unknown): unknown {
  if (e instanceof DriveError) return new ServiceError(e.status, e.code, e.message);
  if (e instanceof DriveAuthError) return new ServiceError(502, 'drive_auth', e.message);
  return e;
}

export interface DriveItem {
  id: string;
  name: string;
  kind: 'folder' | 'file';
  size: number | null;
  modified_time: string | null;
  /** true when it can be loaded as a trace (a .sor file) */
  trace: boolean;
}

const isSor = (name: string) => /\.sor$/i.test(name);

function item(f: DriveFile): DriveItem {
  // shortcuts are already resolved to their targets by the client
  const folder = f.mimeType === FOLDER_MIME;
  return { id: f.id, name: cleanText(f.name, 120), kind: folder ? 'folder' : 'file', size: f.size, modified_time: f.modifiedTime, trace: !folder && isSor(f.name) };
}

export async function driveStatus(config: Config): Promise<{ ready: boolean; status: string; mode: string; account?: string; roots?: Array<{ id: string; name: string; kind: string; error?: string }> }> {
  const r = driveReady(config.drive);
  if (!r.ready) return { ...r, mode: config.drive.mode };
  try {
    const c = driveFor(config);
    return { ...r, mode: config.drive.mode, account: c.auth.describe(), roots: await c.roots() };
  } catch (e) {
    const se = asServiceError(e);
    return { ready: false, status: se instanceof ServiceError ? se.message : 'Google Drive is not reachable.', mode: config.drive.mode };
  }
}

/**
 * List a folder (or search by name) inside the configured roots. Without a folder or query: the roots.
 * Only folders and .sor files are shown; the count of other files is returned so nothing looks missing.
 */
export async function driveList(ctx: ServiceCtx, a: { folder?: string; query?: string; pageToken?: string }): Promise<{ folder: { id: string; name: string } | null; items: DriveItem[]; other_files: number; next_page: string | null; roots?: Array<{ id: string; name: string; kind: string; error?: string }> }> {
  const c = driveFor(ctx.config);
  try {
    if (a.query && a.query.trim()) {
      const hits = (await c.search(a.query)).map(item);
      return { folder: null, items: hits.filter((x) => x.trace), other_files: hits.filter((x) => !x.trace).length, next_page: null };
    }
    if (!a.folder) {
      const roots = await c.roots();
      return { folder: null, items: roots.filter((r) => !r.error).map((r) => ({ id: r.id, name: r.name, kind: 'folder' as const, size: null, modified_time: null, trace: false })), other_files: 0, next_page: null, roots };
    }
    const ref = parseDriveRef(a.folder);
    if (!ref) throw new ServiceError(400, 'invalid_drive_ref', 'folder must be a Drive folder id or link.');
    const r = await c.list(ref.id, a.pageToken);
    const items = r.items.map(item);
    return { folder: { id: r.folder.id, name: cleanText(r.folder.name, 120) }, items: items.filter((x) => x.kind === 'folder' || x.trace), other_files: items.filter((x) => x.kind === 'file' && !x.trace).length + r.hidden, next_page: r.nextPageToken };
  } catch (e) {
    throw asServiceError(e);
  }
}

/** Read one file inside the roots: a Drive file (not a Google Doc), with an allowed extension, within the size limit. */
export async function driveRead(config: Config, ref: string, o: { extensions: RegExp; what: string; maxBytes: number }): Promise<{ bytes: Uint8Array; file: DriveFile; root: string }> {
  const r = parseDriveRef(ref);
  if (!r) throw new ServiceError(400, 'invalid_drive_ref', 'Give a Google Drive file id, drive:<id>, or a drive.google.com link.');
  const c = driveFor(config);
  try {
    const { file, root } = await c.allowed(r.id);
    if (file.mimeType === FOLDER_MIME) throw new ServiceError(400, 'drive_is_folder', `"${cleanText(file.name, 80)}" is a folder. Pick a file in it.`);
    if (file.mimeType.startsWith('application/vnd.google-apps.')) throw new ServiceError(415, 'drive_native_doc', `"${cleanText(file.name, 80)}" is a Google ${file.mimeType.split('.').pop()} document, not a file that can be read as ${o.what}.`);
    if (!o.extensions.test(file.name)) throw new ServiceError(415, 'drive_wrong_type', `"${cleanText(file.name, 80)}" is not ${o.what}.`);
    const bytes = await c.download(file, o.maxBytes);
    return { bytes, file, root };
  } catch (e) {
    throw asServiceError(e);
  }
}

/** Load a .sor file from Drive and analyze it exactly like an upload. */
export async function importDriveTrace(ctx: ServiceCtx, ref: string, opts: { launchM?: number } = {}) {
  const { bytes, file, root } = await driveRead(ctx.config, ref, { extensions: /\.sor$/i, what: 'an OTDR .sor file', maxBytes: ctx.config.maxUploadBytes });
  const out = await analyzeBytes(ctx, bytes, cleanFileName(file.name), opts);
  return { ...out, drive: { file_id: file.id, name: cleanText(file.name, 120), modified_time: file.modifiedTime, root } };
}
