// A FAKE Google OAuth token endpoint, consent page and Drive v3 (the read calls the client makes), for tests.
// The Drive tree is fictional. The token endpoint verifies service-account JWTs against the test key pair,
// refresh tokens against the fake client, and authorization codes with their PKCE verifier.
import { createHash, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const FOLDER = 'application/vnd.google-apps.folder';
export const SHORTCUT = 'application/vnd.google-apps.shortcut';

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  driveId?: string;
  trashed?: boolean;
  content?: Uint8Array;
  size?: number;              // reported size (defaults to content length)
  modifiedTime?: string;
  shortcutDetails?: { targetId: string; targetMimeType: string };
  /** only these principals can see it (default: everyone the fake issues tokens to) */
  visibleTo?: string[];
}

export interface FakeGoogle {
  base: string;
  files: Map<string, FakeFile>;
  drives: Map<string, string>;
  seen: Array<{ method: string; path: string; query: string; auth: string | null; body: string }>;
  keyPem: string;
  saEmail: string;
  client: { id: string; secret: string };
  refreshToken: string;
  /** the last consent URL parameters (for the login test) */
  lastAuth: URLSearchParams | null;
  tokenLifeS: number;
  tokensIssued: number;
  close(): Promise<void>;
}

const b64urlDecode = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export async function startFakeGoogle(): Promise<FakeGoogle> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const tokens = new Map<string, string>(); // access token -> principal
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const fake: FakeGoogle = {
    base: '', files: new Map(), drives: new Map(), seen: [], keyPem,
    saEmail: 'bsx-reader@fictional-project.iam.gserviceaccount.com',
    client: { id: 'fake-client-id.apps.googleusercontent.com', secret: 'fake-client-SECRET-7f3a' },
    refreshToken: '1//fake-REFRESH-token-0a9b8c7d',
    lastAuth: null, tokenLifeS: 3600, tokensIssued: 0,
    close: async () => undefined,
  };
  const send = (res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const issue = (principal: string) => {
    const t = `ya29.fake-${randomBytes(12).toString('hex')}`;
    tokens.set(t, principal);
    fake.tokensIssued++;
    return { access_token: t, expires_in: fake.tokenLifeS, token_type: 'Bearer' };
  };
  const meta = (f: FakeFile) => ({
    id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, ...(f.driveId ? { driveId: f.driveId } : {}), trashed: !!f.trashed,
    ...(f.mimeType !== FOLDER ? { size: String(f.size ?? f.content?.byteLength ?? 0) } : {}),
    modifiedTime: f.modifiedTime ?? '2026-09-20T12:00:00.000Z',
    ...(f.shortcutDetails ? { shortcutDetails: f.shortcutDetails } : {}),
  });

  async function handler(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    let body = '';
    for await (const c of req) body += c;
    fake.seen.push({ method: req.method ?? '', path: u.pathname, query: u.search, auth: (req.headers.authorization as string) ?? null, body });

    // consent page: remember the request, "sign in", redirect with a code
    if (req.method === 'GET' && u.pathname === '/o/oauth2/v2/auth') {
      fake.lastAuth = u.searchParams;
      const code = `4/fake-code-${randomBytes(6).toString('hex')}`;
      codes.set(code, { challenge: u.searchParams.get('code_challenge') ?? '', redirect: u.searchParams.get('redirect_uri') ?? '' });
      const back = new URL(u.searchParams.get('redirect_uri') ?? 'http://127.0.0.1:1');
      back.searchParams.set('code', code);
      back.searchParams.set('state', u.searchParams.get('state') ?? '');
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }

    if (req.method === 'POST' && u.pathname === '/token') {
      const f = new URLSearchParams(body);
      const grant = f.get('grant_type');
      if (grant === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        const [h, p, sig] = String(f.get('assertion')).split('.');
        const ok = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, b64urlDecode(sig));
        const claims = JSON.parse(b64urlDecode(p).toString('utf8'));
        const now = Math.floor(Date.now() / 1000);
        if (!ok || claims.iss !== fake.saEmail || claims.aud !== `${fake.base}/token` || claims.scope !== 'https://www.googleapis.com/auth/drive.readonly' || !(claims.exp > now - 5000000)) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' });
        }
        return send(res, 200, issue(claims.sub ? `user:${claims.sub}` : `sa:${claims.iss}`));
      }
      if (grant === 'refresh_token') {
        if (f.get('client_id') !== fake.client.id || f.get('client_secret') !== fake.client.secret || f.get('refresh_token') !== fake.refreshToken) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        }
        return send(res, 200, issue('user:tech@fictional.example'));
      }
      if (grant === 'authorization_code') {
        const c = codes.get(String(f.get('code')));
        const verifier = String(f.get('code_verifier'));
        const challenge = createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        if (!c || c.challenge !== challenge || c.redirect !== f.get('redirect_uri') || f.get('client_secret') !== fake.client.secret) {
          return send(res, 400, { error: 'invalid_grant', error_description: 'Bad code or verifier.' });
        }
        codes.delete(String(f.get('code')));
        return send(res, 200, { ...issue('user:tech@fictional.example'), refresh_token: fake.refreshToken, scope: 'https://www.googleapis.com/auth/drive.readonly' });
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }

    // Drive v3
    const auth = String(req.headers.authorization ?? '');
    const principal = tokens.get(auth.replace(/^Bearer /, ''));
    if (u.pathname.startsWith('/drive/v3/')) {
      if (!principal) return send(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
      if (u.searchParams.get('supportsAllDrives') !== 'true') return send(res, 400, { error: { code: 400, message: 'fake expects supportsAllDrives=true' } });
    }
    const visible = (f: FakeFile) => !f.visibleTo || f.visibleTo.includes(principal ?? '');
    const dm = /^\/drive\/v3\/drives\/([^/]+)$/.exec(u.pathname);
    if (req.method === 'GET' && dm) {
      const name = fake.drives.get(dm[1]);
      return name ? send(res, 200, { id: dm[1], name }) : send(res, 404, { error: { code: 404, message: 'Shared drive not found' } });
    }
    const fm = /^\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
    if (req.method === 'GET' && fm) {
      const f = fake.files.get(fm[1]);
      if (!f || !visible(f)) return send(res, 404, { error: { code: 404, message: `File not found: ${fm[1]}.` } });
      if (u.searchParams.get('alt') === 'media') {
        if (f.mimeType.startsWith('application/vnd.google-apps.')) return send(res, 403, { error: { code: 403, message: 'Only files with binary content can be downloaded. Use Export with Docs Editors files.' } });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from(f.content ?? new Uint8Array(0)));
        return;
      }
      return send(res, 200, meta(f));
    }
    if (req.method === 'GET' && u.pathname === '/drive/v3/files') {
      const q = u.searchParams.get('q') ?? '';
      let list = [...fake.files.values()].filter(visible);
      const parent = /'([^']+)' in parents/.exec(q);
      if (parent) list = list.filter((f) => f.parents.includes(parent[1]));
      if (/trashed = false/.test(q)) list = list.filter((f) => !f.trashed);
      const nc = /name contains '((?:[^'\\]|\\.)*)'/.exec(q);
      if (nc) {
        const t = nc[1].replace(/\\(.)/g, '$1').toLowerCase();
        list = list.filter((f) => f.name.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.startsWith(t)) || f.name.toLowerCase().startsWith(t));
      }
      if (/mimeType != 'application\/vnd\.google-apps\.folder'/.test(q)) list = list.filter((f) => f.mimeType !== FOLDER);
      if (u.searchParams.get('corpora') === 'drive') list = list.filter((f) => f.driveId === u.searchParams.get('driveId'));
      const size = Number(u.searchParams.get('pageSize') ?? 100);
      const start = Number(u.searchParams.get('pageToken') ?? 0);
      const page = list.slice(start, start + size);
      return send(res, 200, { files: page.map(meta), ...(start + size < list.length ? { nextPageToken: String(start + size) } : {}) });
    }
    return send(res, 404, { error: { code: 404, message: 'The fake knows only the calls the client makes.' } });
  }

  const server: Server = createServer((q, r) => void handler(q, r));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const a = server.address();
  fake.base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}

/** Service account key JSON for the fake (a real key shape, a test-only key). */
export function saKeyJson(fake: FakeGoogle): string {
  return JSON.stringify({ type: 'service_account', project_id: 'fictional-project', private_key_id: 'test-key-1', private_key: fake.keyPem, client_email: fake.saEmail, client_id: '1234567890', token_uri: 'https://oauth2.googleapis.com/token' });
}

export function oauthClientJson(fake: FakeGoogle): string {
  return JSON.stringify({ installed: { client_id: fake.client.id, client_secret: fake.client.secret, auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token', redirect_uris: ['http://localhost'] } });
}
