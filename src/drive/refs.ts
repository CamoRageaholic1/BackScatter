/**
 * Google Drive references: a raw file or folder id, `drive:<id>`, or a Drive / Docs link. Only the id is
 * taken from a link; no URL a caller gives is ever fetched (the API is called with the id).
 */

/** Drive ids are URL-safe base64-ish tokens; shared drive ids are shorter (about 19 characters). */
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,128}$/;

export interface DriveRef {
  id: string;
  kind: 'file' | 'folder' | 'unknown';
}

const HOSTS = new Set(['drive.google.com', 'docs.google.com']);

/** Parse a reference, or return null when it is not one. */
export function parseDriveRef(input: unknown): DriveRef | null {
  const s = String(input ?? '').trim();
  if (!s || s.length > 2048) return null;
  const pre = /^drive:(.+)$/i.exec(s);
  if (pre) return DRIVE_ID_RE.test(pre[1]) ? { id: pre[1], kind: 'unknown' } : null;
  if (DRIVE_ID_RE.test(s)) return { id: s, kind: 'unknown' };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname.toLowerCase())) return null;
  const path = u.pathname;
  const m =
    /\/file\/d\/([A-Za-z0-9_-]+)/.exec(path) ??
    /\/(?:document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]+)/.exec(path);
  if (m && DRIVE_ID_RE.test(m[1])) return { id: m[1], kind: 'file' };
  const f = /\/folders\/([A-Za-z0-9_-]+)/.exec(path);
  if (f && DRIVE_ID_RE.test(f[1])) return { id: f[1], kind: 'folder' };
  const q = u.searchParams.get('id');
  if (q && DRIVE_ID_RE.test(q) && /^\/(open|uc|file\/?)?$/.test(path.replace(/\/+$/, '') || '/')) return { id: q, kind: 'unknown' };
  return null;
}

/** A comma separated list of ids or links (GDRIVE_FOLDER_IDS, GDRIVE_DRIVE_IDS). */
export function parseIdList(raw: string | undefined | null): { ids: string[]; bad: string[] } {
  const ids: string[] = [];
  const bad: string[] = [];
  for (const part of String(raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const r = parseDriveRef(part);
    if (r) ids.push(r.id);
    else bad.push(part.slice(0, 60));
  }
  return { ids: [...new Set(ids)], bad };
}

/** A string Drive's query language can hold: backslash and single quote escaped. */
export function qString(v: string): string {
  return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}
