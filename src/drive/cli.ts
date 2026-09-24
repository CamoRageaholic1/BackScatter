/**
 * bsx drive login [--account you@company.com]   sign in once (OAuth, read-only); writes GDRIVE_TOKEN_FILE
 * bsx drive status                              who the service reads as, and the folders it may read
 * bsx drive ls [folder id or link] [--q text] [--page token] [--json]
 *                                               folders and .sor files (inside the configured folders only)
 * Anywhere a .sor or .geojson path is taken (analyze, locate, ask, geojson), a Drive link or drive:<id> works.
 */
import type { Config } from '../config.js';
import { ServiceError } from '../tools/service.js';
import type { ServiceCtx } from '../tools/types.js';
import { driveList, driveStatus } from './index.js';
import { driveLogin } from './login.js';

export const DRIVE_USAGE = `bsx drive login [--account you@company.com]   sign in to Google Drive (read-only), once
bsx drive status                              the account and the folders this service may read
bsx drive ls [folder id or link] [--q text]   folders and .sor files in those folders`;

const kb = (n: number | null) => (n === null ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export async function runDriveCli(sub: string | undefined, a: { pos: string[]; flags: Record<string, string | boolean> }, io: { ctx: ServiceCtx; config: Config; out: (s: string) => void }): Promise<number> {
  const { out, config } = io;
  if (sub === 'login') {
    // In Docker: GDRIVE_LOGIN_PORT fixed and published to the host's 127.0.0.1, GDRIVE_LOGIN_HOST=0.0.0.0 inside the container
    const port = Number(process.env.GDRIVE_LOGIN_PORT ?? '');
    const host = process.env.GDRIVE_LOGIN_HOST;
    if (process.env.GDRIVE_LOGIN_PORT && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new ServiceError(400, 'invalid_request', 'GDRIVE_LOGIN_PORT must be 1024 to 65535');
    if (host && host !== '127.0.0.1' && host !== '0.0.0.0') throw new ServiceError(400, 'invalid_request', 'GDRIVE_LOGIN_HOST must be 127.0.0.1 or 0.0.0.0');
    const r = await driveLogin(config.drive, {
      ...(process.env.GDRIVE_LOGIN_PORT ? { port } : {}),
      ...(host ? { listenHost: host as '127.0.0.1' | '0.0.0.0' } : {}),
      account: typeof a.flags.account === 'string' ? a.flags.account : undefined,
      openUrl: (url) => {
        out('Open this link in the browser you use for your company Google account, and allow read-only Drive access:');
        out('');
        out(url);
        out('');
        out('Waiting for the browser (5 minutes)...');
      },
    });
    out(`Signed in. Refresh token saved to ${r.tokenFile} (mode 0600, scope ${r.scope}).`);
    out('Next: set GDRIVE_FOLDER_IDS to the folders to read from, then `bsx drive status`.');
    return 0;
  }
  if (sub === 'status') {
    const s = await driveStatus(config);
    if (a.flags.json) out(JSON.stringify(s, null, 2));
    else {
      out(s.status);
      if (s.account) out(`  reads as: ${s.account}`);
      for (const r of s.roots ?? []) out(`  ${r.kind === 'shared_drive' ? 'shared drive' : 'folder'} ${r.id}  ${r.name}${r.error ? `  (cannot read: ${r.error})` : ''}`);
    }
    return s.ready ? 0 : 2;
  }
  if (sub === 'ls') {
    const r = await driveList(io.ctx, { folder: a.pos[2], query: typeof a.flags.q === 'string' ? a.flags.q : undefined, pageToken: typeof a.flags.page === 'string' ? a.flags.page : undefined });
    if (a.flags.json) {
      out(JSON.stringify(r, null, 2));
      return 0;
    }
    out(r.folder ? `${r.folder.name} (${r.folder.id})` : typeof a.flags.q === 'string' ? `Search "${a.flags.q}"` : 'Configured folders');
    for (const x of r.items) out(`  ${x.kind === 'folder' ? 'folder' : '.sor  '}  ${x.id}  ${x.name}${x.kind === 'file' ? `  ${kb(x.size)}  ${x.modified_time?.slice(0, 16).replace('T', ' ') ?? ''}` : ''}`);
    if (!r.items.length) out('  (no folders or .sor files)');
    if (r.other_files) out(`  ${r.other_files} other file${r.other_files === 1 ? '' : 's'} not shown`);
    if (r.next_page) out(`  more: bsx drive ls ${r.folder?.id ?? ''} --page ${r.next_page}`);
    out('');
    out('Load one: bsx locate drive:<id>   (or analyze / ask)');
    return 0;
  }
  out(DRIVE_USAGE);
  return sub ? 1 : 0;
}

export { ServiceError };
