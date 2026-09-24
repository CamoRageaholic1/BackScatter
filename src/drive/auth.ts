/**
 * Google OAuth 2.0 access tokens for the Drive client, read-only scope only.
 *
 *   service_account  a service account key file (JSON). The account reads what is shared with it (a folder
 *                    or a shared drive it is a member of). With GDRIVE_IMPERSONATE it acts as that user
 *                    through domain-wide delegation, which a Workspace admin must grant for this scope.
 *   oauth            a user's refresh token, from `bsx drive login` (an installed-app OAuth client of your
 *                    own Google Cloud project; make the consent screen Internal to your Workspace).
 *
 * Tokens and keys are never logged or returned; every error message is redacted. The token endpoint is
 * Google's unless a test double is explicitly allowed (config.ts).
 */
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DRIVE_SCOPE, type DriveSettings } from '../config.js';

export class DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export interface TokenSource {
  /** A valid access token (cached until a minute before it expires). */
  token(): Promise<string>;
  /** Drop the cached token (after a 401). */
  reset(): void;
  /** Who the token acts as, for status output (never a secret). */
  describe(): string;
  /** Strings to redact from any message. */
  secrets(): string[];
}

export interface AuthOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function redactAll(msg: string, secrets: string[]): string {
  let out = String(msg);
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join('***');
  return out;
}

function readJson(path: string, what: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new DriveAuthError(`${what} cannot be read (${path})`);
  }
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
    return j as Record<string, unknown>;
  } catch {
    throw new DriveAuthError(`${what} is not a JSON object (${path})`);
  }
}

async function postForm(url: string, form: Record<string, string>, o: AuthOptions, secrets: string[]): Promise<{ access_token: string; expires_in: number; refresh_token?: string; scope?: string }> {
  const f = o.fetchImpl ?? fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), o.timeoutMs ?? 20_000);
  let res: Response;
  try {
    res = await f(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString(), signal: ac.signal, redirect: 'manual' });
  } catch (e) {
    throw new DriveAuthError(redactAll(`Google token request failed: ${(e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message}`, secrets));
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text().catch(() => '');
  let body: Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    /* not JSON */
  }
  if (!res.ok || typeof body.access_token !== 'string') {
    // Google answers {error, error_description}; both are safe to show once redacted
    const why = [body.error, body.error_description].filter((x) => typeof x === 'string').join(': ').slice(0, 200);
    throw new DriveAuthError(redactAll(`Google token request failed: HTTP ${res.status}${why ? ` (${why})` : ''}`, secrets));
  }
  return body as { access_token: string; expires_in: number; refresh_token?: string; scope?: string };
}

class Cached implements TokenSource {
  private cur: { token: string; until: number } | null = null;
  private pending: Promise<string> | null = null;
  constructor(
    private readonly fetchToken: () => Promise<{ access_token: string; expires_in: number }>,
    private readonly who: string,
    private readonly secretList: () => string[],
    private readonly now: () => number,
  ) {}
  async token(): Promise<string> {
    if (this.cur && this.now() < this.cur.until) return this.cur.token;
    // one refresh at a time
    this.pending ??= this.fetchToken()
      .then((t) => {
        const life = Number.isFinite(t.expires_in) && t.expires_in > 0 ? t.expires_in : 3600;
        this.cur = { token: t.access_token, until: this.now() + Math.max(0, life - 60) * 1000 };
        return t.access_token;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }
  reset(): void {
    this.cur = null;
  }
  describe(): string {
    return this.who;
  }
  secrets(): string[] {
    return [...this.secretList(), ...(this.cur ? [this.cur.token] : [])];
  }
}

/** Service account: a signed JWT (RS256) exchanged for an access token. */
export function serviceAccountSource(s: DriveSettings, o: AuthOptions = {}): TokenSource {
  const key = readJson(s.serviceAccountFile as string, 'GDRIVE_SERVICE_ACCOUNT_FILE');
  const email = key.client_email;
  const pem = key.private_key;
  if (key.type !== 'service_account' || typeof email !== 'string' || typeof pem !== 'string') {
    throw new DriveAuthError('GDRIVE_SERVICE_ACCOUNT_FILE is not a service account key (needs type "service_account", client_email and private_key)');
  }
  const now = o.now ?? Date.now;
  const secrets = () => [pem];
  const fetchToken = async () => {
    const iat = Math.floor(now() / 1000);
    const claims: Record<string, unknown> = { iss: email, scope: DRIVE_SCOPE, aud: s.tokenUrl, iat, exp: iat + 3600 };
    if (s.impersonate) claims.sub = s.impersonate;
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(typeof key.private_key_id === 'string' ? { kid: key.private_key_id } : {}) }))}.${b64url(JSON.stringify(claims))}`;
    let sig: string;
    try {
      sig = b64url(createSign('RSA-SHA256').update(unsigned).sign(pem));
    } catch {
      throw new DriveAuthError('GDRIVE_SERVICE_ACCOUNT_FILE private_key could not sign (not an RSA private key)');
    }
    return postForm(s.tokenUrl, { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }, o, [...secrets(), unsigned, sig]);
  };
  return new Cached(fetchToken, s.impersonate ? `service account ${email} acting as ${s.impersonate}` : `service account ${email}`, secrets, now);
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/** An installed-app ("Desktop app") OAuth client JSON as downloaded from Google Cloud. */
export function readOAuthClient(path: string): OAuthClient {
  const j = readJson(path, 'GDRIVE_OAUTH_CLIENT_FILE');
  const c = (j.installed ?? j.web ?? j) as Record<string, unknown>;
  if (typeof c.client_id !== 'string' || typeof c.client_secret !== 'string') throw new DriveAuthError('GDRIVE_OAUTH_CLIENT_FILE has no client_id / client_secret (download the OAuth client JSON for a Desktop app)');
  return { clientId: c.client_id, clientSecret: c.client_secret };
}

/** A user's refresh token (written by `bsx drive login`). */
export function oauthSource(s: DriveSettings, o: AuthOptions = {}): TokenSource {
  const client = readOAuthClient(s.oauthClientFile as string);
  const now = o.now ?? Date.now;
  let tok: { refresh_token?: unknown; account?: unknown };
  try {
    tok = readJson(s.tokenFile as string, 'GDRIVE_TOKEN_FILE');
  } catch {
    throw new DriveAuthError('No Google Drive login yet: run `bsx drive login` (it writes GDRIVE_TOKEN_FILE)');
  }
  if (typeof tok.refresh_token !== 'string' || !tok.refresh_token) throw new DriveAuthError('GDRIVE_TOKEN_FILE has no refresh_token: run `bsx drive login` again');
  const refresh = tok.refresh_token;
  const secrets = () => [refresh, client.clientSecret];
  const fetchToken = () => postForm(s.tokenUrl, { grant_type: 'refresh_token', refresh_token: refresh, client_id: client.clientId, client_secret: client.clientSecret }, o, secrets());
  const who = typeof tok.account === 'string' && tok.account ? `Google account ${tok.account}` : 'the Google account that ran `bsx drive login`';
  return new Cached(fetchToken, who, secrets, now);
}

export function tokenSourceFor(s: DriveSettings, o: AuthOptions = {}): TokenSource {
  if (s.mode === 'service_account') return serviceAccountSource(s, o);
  if (s.mode === 'oauth') return oauthSource(s, o);
  throw new DriveAuthError('Google Drive is not configured');
}

export { postForm as _postFormForLogin };
