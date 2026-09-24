/**
 * `bsx drive login`: the OAuth installed-app flow on a loopback address, with PKCE (RFC 7636) and a
 * state check. The browser consent page is Google's; this only listens on 127.0.0.1 for the redirect,
 * exchanges the code, and writes the refresh token to GDRIVE_TOKEN_FILE with mode 0600.
 * Scope: drive.readonly. The token file is a credential: keep it out of the repo and off shared disks.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DRIVE_SCOPE, type DriveSettings } from '../config.js';
import { DriveAuthError, readOAuthClient, redactAll, _postFormForLogin as postForm, type AuthOptions } from './auth.js';

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export interface LoginOptions extends AuthOptions {
  /** Shows the consent URL (the CLI prints it; tests follow it). */
  openUrl: (url: string) => void | Promise<void>;
  timeoutMs?: number;
  /** Optional account label stored beside the token for status output (e.g. the email you signed in with). */
  account?: string;
  /** Fixed port (default: any free one). Needed in Docker, where the port is published to the host. */
  port?: number;
  /** Listen address: 127.0.0.1 (default), or 0.0.0.0 inside a container whose port is published to the host's 127.0.0.1 only. */
  listenHost?: '127.0.0.1' | '0.0.0.0';
}

const PAGE = (msg: string) => `<!doctype html><meta charset="utf-8"><title>backscatter</title><body style="font:16px system-ui;padding:2rem">${msg}</body>`;

export async function driveLogin(s: DriveSettings, o: LoginOptions): Promise<{ tokenFile: string; scope: string }> {
  if (!s.oauthClientFile || !s.tokenFile) throw new DriveAuthError('Set GDRIVE_OAUTH_CLIENT_FILE (the Desktop app OAuth client JSON) and GDRIVE_TOKEN_FILE (where to keep the refresh token) first.');
  const client = readOAuthClient(s.oauthClientFile);
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(24));

  const server = createServer();
  await new Promise<void>((r, j) => {
    server.once('error', j);
    server.listen(o.port ?? 0, o.listenHost ?? '127.0.0.1', () => r());
  });
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}`;

  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new DriveAuthError('No answer from the browser within the time limit; run `bsx drive login` again.'));
    }, o.timeoutMs ?? 5 * 60_000);
    server.on('request', (req, res) => {
      const u = new URL(req.url ?? '/', redirectUri);
      if (u.pathname !== '/') {
        res.writeHead(404).end();
        return;
      }
      const err = u.searchParams.get('error');
      const got = u.searchParams.get('code');
      if (u.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('This sign-in link does not belong to the running <code>bsx drive login</code>. Start it again.'));
        return;
      }
      clearTimeout(timer);
      if (err || !got) {
        res.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('Google did not grant access. You can close this tab.'));
        server.close();
        reject(new DriveAuthError(`Google sign-in was not completed (${String(err ?? 'no code').slice(0, 60)}).`));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE('Signed in. Drive access is read-only. You can close this tab and go back to the terminal.'));
      server.close();
      resolve(got);
    });
    const auth = new URL(s.authUrl);
    auth.search = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: DRIVE_SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    }).toString();
    Promise.resolve(o.openUrl(auth.toString())).catch((e) => {
      clearTimeout(timer);
      server.close();
      reject(e);
    });
  });

  const tok = await postForm(s.tokenUrl, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri, client_id: client.clientId, client_secret: client.clientSecret }, o, [code, verifier, client.clientSecret]);
  if (!tok.refresh_token) throw new DriveAuthError('Google returned no refresh token. Remove this app from your Google account permissions and run `bsx drive login` again.');
  const scope = tok.scope ?? DRIVE_SCOPE;
  if (!scope.split(/\s+/).includes(DRIVE_SCOPE)) throw new DriveAuthError(redactAll(`Google granted "${scope}", not ${DRIVE_SCOPE}.`, [tok.refresh_token]));
  mkdirSync(dirname(s.tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(s.tokenFile, JSON.stringify({ refresh_token: tok.refresh_token, scope, created: new Date().toISOString(), ...(o.account ? { account: o.account } : {}) }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(s.tokenFile, 0o600);
  return { tokenFile: s.tokenFile, scope };
}
