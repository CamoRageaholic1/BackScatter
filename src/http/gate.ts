/**
 * Sign-in through a gate (AUTH_MODE=proxy). The service runs behind an identity-aware proxy that signs
 * people in with Microsoft Entra ID or Google, and it trusts one thing only: the signed token that gate
 * adds to every request. Unsigned identity headers (x-forwarded-email, x-forwarded-user,
 * x-goog-authenticated-user-email, x-amzn-oidc-identity, x-ms-client-principal) are never read.
 *
 * Presets, each from the vendor's documentation:
 *   alb         AWS Application Load Balancer, authenticate-oidc (Entra ID or Google as the IdP).
 *               Header x-amzn-oidc-data, ES256, base64url WITH padding. Key per kid, PEM, from
 *               https://public-keys.auth.elb.<region>.amazonaws.com/<kid> (GovCloud: the S3 bucket per region).
 *               The JWT header's `signer` must be this ALB's ARN, its `iss` (the IdP) and `client` (the listener rule's
 *               OIDC client ID) are pinned (required in production, src/config.ts). With Google
 *               as the IdP, the claims come from Google's userinfo: email_verified, and hd for the domain check.
 *   cloudflare  Cloudflare Access (any IdP, including Entra ID and Google together). Header
 *               cf-access-jwt-assertion, RS256, keys from https://<team>.cloudflareaccess.com/cdn-cgi/access/certs,
 *               iss https://<team>.cloudflareaccess.com, aud contains the application's AUD tag.
 *   iap         Google Cloud Identity-Aware Proxy. Header x-goog-iap-jwt-assertion, ES256, keys from
 *               https://www.gstatic.com/iap/verify/public_key-jwk, iss https://cloud.google.com/iap, aud as configured.
 *   oidc        The Entra ID and/or Google ID token itself, passed by oauth2-proxy (--pass-authorization-header:
 *               Authorization: Bearer <id token>) or by App Service / Container Apps authentication
 *               (x-ms-token-aad-id-token, x-ms-token-google-id-token). RS256.
 *               Entra: iss https://login.microsoftonline.com/<tenant>/v2.0 (or https://sts.windows.net/<tenant>/),
 *               tid must be the tenant, aud the app's client id. Entra's own guidance is that email and
 *               preferred_username must not be used for authorization, so the control is the pinned tenant plus
 *               "Assignment required" on the app; the account is identified by oid.
 *               Google: iss https://accounts.google.com, aud the client id, email_verified, and hd (the Workspace
 *               domain) in AUTH_ALLOWED_DOMAINS.
 *
 * Every token: exactly the preset's algorithm (never "none", never HMAC), a known kid, the signature, exp
 * (60 s skew), nbf and iat when present. Keys are fetched from the fixed vendor URLs only (never from jku, x5u
 * or jwk in a token), cached, and refetched at most every 30 s for an unknown kid.
 */
import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import type { Scope } from '../config.js';
import type { RoleSettings } from '../roles.js';

export type GatePreset = 'alb' | 'cloudflare' | 'iap' | 'oidc';

export interface GateSettings {
  preset: GatePreset;
  /** Lowercase request header names the token may arrive in, in order. */
  headers: string[];
  /**
   * issuers: the identity providers the ALB may sign in with; clients: the OIDC client IDs of its listener rules, checked
   * against the token's `client`. Both are required in production; empty outside it means "any the ALB is configured for".
   */
  alb: { arn: string; region: string; issuers: string[]; clients: string[]; keysBase: string } | null;
  cloudflare: { issuer: string; aud: string; jwks: string } | null;
  iap: { aud: string; jwks: string } | null;
  entra: { tenant: string; clientId: string; jwks: string; jwksV1: string } | null;
  google: { clientId: string; jwks: string } | null;
  /** Extra check on the signed account: Workspace domain (hd) for Google, email domain otherwise. */
  allowedDomains: string[];
  allowedEmails: string[];
  /** What a member gets (AUTH_USER_SCOPES): never `admin`. */
  scopes: Scope[];
  /** Who is an admin or a viewer instead (src/roles.ts). */
  roles: RoleSettings;
  skewS: number;
}

/**
 * Where a signed-in account belongs, read from the signed token only: the input for mapping it to an organization
 * (the backbone plan, section C). Nothing here is acted on yet; with one organization every account maps to it.
 *  - entra_tenant: the Entra tenant id, from `tid` (oidc) or the pinned issuer the ALB signed (alb with Entra);
 *  - google_domain: the Google Workspace domain `hd`, only with a verified email (alb with Google, iap, oidc Google);
 *  - email_domain: the domain of the email the gate states (Cloudflare Access, an ALB with another identity provider):
 *    weak, the service cannot tell who vouches for it;
 *  - none: the token says nothing usable (iap without hd).
 */
export type GateOrg = { kind: 'entra_tenant' | 'google_domain' | 'email_domain'; id: string } | { kind: 'none' };

export interface GateUser {
  /**
   * Stable, non-reversible id for this account (owner of its traces, rate limit bucket). Unchanged by the fields below:
   * it names the PERSIST_DIR folder, so it must stay the same for an account that is already signed in.
   */
  id: string;
  /** The account's email or sign-in name as the signed token states it, for display and the audit log. */
  email: string | null;
  name: string | null;
  /**
   * With `subject`, the key for a person: who vouches for the account (the token's issuer, as the gate checked it, with
   * one spelling per identity provider: Google's two spellings are one, an Entra v1 issuer is written as the tenant's v2
   * one). Never an email: the same email at Entra and at Google is two people, and an email given to a new hire is a new
   * person. alb: the issuer in the header the load balancer signed (empty only outside production, when no issuer is
   * pinned and the load balancer sent none).
   */
  issuer: string;
  /** The account's id at that issuer: `oid` for an Entra ID token (oidc), else `sub` (Cloudflare: `common_name` without `sub`). */
  subject: string;
  org: GateOrg;
  /** Entra app roles from an Entra ID token (oidc): plain strings only, at most 50. Empty for every other gate (roles come from configuration). */
  roles: string[];
  /** Entra ID token (oidc): `idp` names another identity provider than the issuer, so the account is a guest from elsewhere. Recorded, not acted on yet. */
  guest: boolean;
}

export type GateResult =
  | { ok: true; user: GateUser }
  | { ok: false; present: boolean; reason: string; status: 401 | 403 | 503 };

export const GATE_HEADERS: Record<GatePreset, string[]> = {
  alb: ['x-amzn-oidc-data'],
  cloudflare: ['cf-access-jwt-assertion'],
  iap: ['x-goog-iap-jwt-assertion'],
  oidc: ['authorization'],
};

export const ENTRA_ISSUER = (tenant: string) => `https://login.microsoftonline.com/${tenant}/v2.0`;
export const ENTRA_ISSUER_V1 = (tenant: string) => `https://sts.windows.net/${tenant}/`;
export const ENTRA_JWKS = (tenant: string) => `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`;
export const ENTRA_JWKS_V1 = (tenant: string) => `https://login.microsoftonline.com/${tenant}/discovery/keys`;
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
/**
 * Is this issuer Google's, however it is spelled? Compared by host name, not by string: a scheme or none, any case, a
 * trailing dot, a default port or a trailing slash still name accounts.google.com. Used wherever Google's checks
 * (verified email, the domain or address list) are decided, so a different spelling cannot skip them.
 */
export function isGoogleIssuer(iss: string): boolean {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(iss) ? iss : `https://${iss}`);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return false;
    return u.hostname.replace(/\.+$/, '') === 'accounts.google.com' && (u.port === '' || u.port === '443');
  } catch {
    return false;
  }
}
export const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
export const IAP_ISSUER = 'https://cloud.google.com/iap';
export const IAP_JWKS = 'https://www.gstatic.com/iap/verify/public_key-jwk';
export const cloudflareIssuer = (teamHost: string) => `https://${teamHost}`;
export const cloudflareJwks = (teamHost: string) => `https://${teamHost}/cdn-cgi/access/certs`;
export function albKeysBase(region: string): string {
  if (region.startsWith('us-gov-')) return `https://s3-${region}.amazonaws.com/aws-elb-public-keys-prod-${region}`;
  return `https://public-keys.auth.elb.${region}.amazonaws.com`;
}

type Alg = 'ES256' | 'RS256';
const MAX_TOKEN = 16 * 1024;
const KID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const SEG = /^[A-Za-z0-9_-]+$/;
const SEG_PADDED = /^[A-Za-z0-9_\-+/]+={0,2}$/;

class Reject extends Error {
  constructor(
    readonly reason: string,
    readonly status: 401 | 403 | 503 = 401,
  ) {
    super(reason);
  }
}

/** How many = signs end s (a validated padded segment has at most two). */
function trailingEquals(s: string): number {
  let n = 0;
  while (n < s.length && s[s.length - 1 - n] === '=') n++;
  return n;
}

function decodeSeg(s: string, padded: boolean): Buffer {
  if (!(padded ? SEG_PADDED : SEG).test(s)) throw new Reject('malformed token');
  return Buffer.from(s.slice(0, s.length - trailingEquals(s)), 'base64url');
}

function json(b: Buffer): Record<string, unknown> {
  try {
    const v = JSON.parse(b.toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new Reject('malformed token');
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d{9,11}$/.test(v) ? Number(v) : null);

function keyFits(key: KeyObject, alg: Alg): boolean {
  if (alg === 'ES256') return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
  return key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
}

export type FetchText = (url: string) => Promise<string>;

/** GET with a 5 s timeout, no redirects and a 256 KB cap. */
export const fetchText: FetchText = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error', headers: { accept: 'application/json, application/x-pem-file, text/plain' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > 256 * 1024) {
      await reader.cancel();
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
};

/** How long to wait between tries while no signing key has ever been fetched: requests in between are refused at once. */
export const FIRST_FETCH_RETRY_MS = 5_000;

/**
 * A JWKS document, cached for an hour; an unknown kid refetches it at most every 30 s. Before the first fetch has worked
 * (the identity provider down at startup), it is tried at most every FIRST_FETCH_RETRY_MS, and a request in between gets
 * the 503 at once, so callers with no credential cannot turn into one outbound fetch each (review finding, 2026-12-15).
 */
class JwksSource {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private tryAt = 0;
  private inflight: Promise<void> | null = null;
  constructor(
    private url: string,
    private get: FetchText,
    private now: () => number,
  ) {}

  async key(kid: string): Promise<KeyObject | null> {
    const t = this.now();
    const fresh = this.fetchedAt > 0 && t - this.fetchedAt < 3600_000;
    if (fresh && this.keys.has(kid)) return this.keys.get(kid)!;
    if (!this.fetchedAt) {
      if (!this.inflight && this.tryAt > 0 && t - this.tryAt < FIRST_FETCH_RETRY_MS) throw new Reject('signing keys unavailable (waiting to try again)', 503);
      await this.refresh();
    } else if (t - this.tryAt >= 30_000) await this.refresh();
    return this.keys.get(kid) ?? null;
  }

  private refresh(): Promise<void> {
    this.inflight ??= (async () => {
      this.tryAt = this.now();
      try {
        const doc = JSON.parse(await this.get(this.url)) as { keys?: Array<Record<string, unknown>> };
        const next = new Map<string, KeyObject>();
        for (const k of Array.isArray(doc.keys) ? doc.keys : []) {
          const kid = str(k.kid);
          if (!kid || k.use === 'enc') continue;
          const pub =
            k.kty === 'RSA' ? { kty: 'RSA', n: k.n, e: k.e } : k.kty === 'EC' ? { kty: 'EC', crv: k.crv, x: k.x, y: k.y } : null;
          if (!pub) continue;
          try {
            next.set(kid, createPublicKey({ key: pub as never, format: 'jwk' }));
          } catch {
            /* skip a key we cannot import */
          }
        }
        if (!next.size) throw new Error('no usable keys');
        this.keys = next;
        this.fetchedAt = this.now();
      } catch (e) {
        if (!this.fetchedAt) throw new Reject(`signing keys unavailable (${(e as Error).message.slice(0, 60)})`, 503);
        // keep serving the keys we have
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}

/** What an unauthenticated caller can make the ALB key source hold or fetch (the numbers a test pins). */
export const ALB_KEY_LIMITS = {
  /** keys kept (one per kid; a day each) */
  keys: 32,
  /** unknown kids remembered (30 s each) */
  misses: 32,
  /** outbound key fetches in any 60 s window, for all callers together */
  fetchesPerWindow: 8,
  /** the share of those one caller address may spend */
  fetchesPerAddress: 2,
  /** caller addresses tracked at once (the oldest is forgotten first) */
  addresses: 512,
  windowMs: 60_000,
} as const;

/**
 * ALB: one PEM per kid. A token names its own kid before it is trusted, so every bound below is on what an unsigned
 * token can cause, and none of them can take a key the service already holds away from the people signed in with it:
 *  - a key already held is served without touching any budget (a key older than a day is served as it is when the
 *    budget is spent, and refreshed when it is not);
 *  - an unknown kid costs one fetch, from a budget of ALB_KEY_LIMITS.fetchesPerWindow a minute for all callers and
 *    ALB_KEY_LIMITS.fetchesPerAddress for one caller address; when either is spent the answer is a 503 (the service
 *    cannot look the key up right now, retry), never a 401, so it does not count against anyone's sign-in throttle;
 *  - only a 404 from the key server means "no such key" (401, the token is wrong); anything else is the key server
 *    being unavailable (503);
 *  - the cache of keys and the memory of unknown kids are bounded.
 * The caller (Gate.check) has already refused a token whose signer, issuer or client is not the pinned one, so a
 * fetch is spent only on a token that names this ALB.
 */
class AlbKeySource {
  private keys = new Map<string, { key: KeyObject; at: number }>();
  private misses = new Map<string, { at: number; status: 401 | 503; reason: string }>();
  private inflight = new Map<string, Promise<KeyObject>>();
  private fetchedAt: number[] = [];
  private byAddress = new Map<string, number[]>();
  constructor(
    private base: string,
    private get: FetchText,
    private now: () => number,
  ) {}

  /** Entries held and fetches in the current window (for tests and diagnostics). */
  stats(): { keys: number; misses: number; fetchesInWindow: number; addresses: number } {
    const t = this.now();
    return { keys: this.keys.size, misses: this.misses.size, fetchesInWindow: this.fetchedAt.filter((x) => t - x < ALB_KEY_LIMITS.windowMs).length, addresses: this.byAddress.size };
  }

  /** Take one fetch from the budget for `from`, or say why not. */
  private spend(from: string, t: number): string | null {
    this.fetchedAt = this.fetchedAt.filter((x) => t - x < ALB_KEY_LIMITS.windowMs);
    const mine = (this.byAddress.get(from) ?? []).filter((x) => t - x < ALB_KEY_LIMITS.windowMs);
    if (mine.length >= ALB_KEY_LIMITS.fetchesPerAddress) return 'too many signing key lookups from this address';
    if (this.fetchedAt.length >= ALB_KEY_LIMITS.fetchesPerWindow) return 'too many signing key lookups just now';
    this.fetchedAt.push(t);
    mine.push(t);
    this.remember(this.byAddress, from, mine, ALB_KEY_LIMITS.addresses);
    return null;
  }

  async key(kid: string, from = ''): Promise<KeyObject | null> {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(kid)) return null;
    const t = this.now();
    const c = this.keys.get(kid);
    if (c && t - c.at < 86400_000) return c.key;
    const m = c ? undefined : this.misses.get(kid);
    if (m && t - m.at < 30_000) throw new Reject(m.reason, m.status);
    const running = this.inflight.get(kid);
    if (running) return running;
    const refused = this.spend(from, t);
    if (refused) {
      if (c) return c.key; // a day-old key is still the key: serve it, refresh when there is budget
      throw new Reject(`${refused}; try again shortly`, 503);
    }
    const run = this.fetchKey(kid, t, c?.key ?? null).finally(() => this.inflight.delete(kid));
    this.inflight.set(kid, run);
    return run;
  }

  private async fetchKey(kid: string, t: number, stale: KeyObject | null): Promise<KeyObject> {
    let key: KeyObject;
    try {
      const pem = await this.get(`${this.base}/${kid}`);
      if (!pem.includes('-----BEGIN PUBLIC KEY-----')) throw new Error('not a PEM public key');
      key = createPublicKey(pem);
    } catch (e) {
      if (stale) return stale; // keep serving the key we have
      const msg = (e as Error).message;
      // Only the key server's own "no such key" (404) says the token is wrong. A 403, an HTML page from an egress
      // proxy, a timeout or a 5xx is the key server being unavailable: 503, and nobody's sign-in is counted as failed.
      const miss = msg === 'HTTP 404' ? { at: t, status: 401 as const, reason: 'token is signed with an unknown key' } : { at: t, status: 503 as const, reason: `signing key unavailable (${msg.slice(0, 60)})` };
      // Only "no such key" is remembered. An outage is not: the budget already bounds the fetches, and remembering it
      // would keep a real user's key out for half a minute after the key server is back.
      if (miss.status === 401) this.remember(this.misses, kid, miss, ALB_KEY_LIMITS.misses);
      throw new Reject(miss.reason, miss.status);
    }
    this.misses.delete(kid);
    this.remember(this.keys, kid, { key, at: t }, ALB_KEY_LIMITS.keys);
    return key;
  }

  /** Insert into a Map that may hold at most `max` entries: the oldest goes first. */
  private remember<V>(map: Map<string, V>, k: string, v: V, max: number): void {
    map.delete(k);
    while (map.size >= max) map.delete(map.keys().next().value as string);
    map.set(k, v);
  }
}

const idOf = (...parts: string[]) => 'u' + createHash('sha256').update('backscatter-user:' + parts.join('|'), 'utf8').digest('hex').slice(0, 15);
const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ENTRA_ISSUER_RE = new RegExp(`^https://login\\.microsoftonline\\.com/(${GUID})/v2\\.0$`, 'i');
const ENTRA_ISSUER_V1_RE = new RegExp(`^https://sts\\.windows\\.net/(${GUID})/$`, 'i');
/** The Entra tenant an issuer names, in its v2 or v1 form (lower case), or null for any other issuer. */
export function entraTenantOf(iss: string): string | null {
  const m = ENTRA_ISSUER_RE.exec(iss) ?? ENTRA_ISSUER_V1_RE.exec(iss);
  return m ? m[1].toLowerCase() : null;
}
const GOOGLE_ISSUER = 'https://accounts.google.com';
const ROLE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** Entra app roles as the signed token lists them: strings of a plain shape, each once, at most 50; anything else is dropped. */
function rolesOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((r): r is string => typeof r === 'string' && ROLE_RE.test(r)))].slice(0, 50);
}
/** The organization claim of an account whose domain the service cannot verify: its email's domain, or none. */
const emailOrg = (email: string | null): GateOrg => {
  const d = domainOf(email);
  return d ? { kind: 'email_domain', id: d } : { kind: 'none' };
};
const lc = (s: string | null) => (s ? s.toLowerCase() : null);
const domainOf = (email: string | null) => (email && email.includes('@') ? email.slice(email.lastIndexOf('@') + 1).toLowerCase() : null);

export class Gate {
  private sources = new Map<string, JwksSource>();
  private alb: AlbKeySource | null = null;
  constructor(
    readonly s: GateSettings,
    private opts: { fetchText?: FetchText; now?: () => number } = {},
  ) {
    if (s.alb) this.alb = new AlbKeySource(s.alb.keysBase, this.fetch, this.now);
  }

  /** What the ALB key source holds and has fetched (null for other gates). For tests and diagnostics. */
  albKeyStats(): { keys: number; misses: number; fetchesInWindow: number; addresses: number } | null {
    return this.alb ? this.alb.stats() : null;
  }

  private get fetch(): FetchText {
    return this.opts.fetchText ?? fetchText;
  }
  private now = () => (this.opts.now ?? Date.now)();

  private jwks(url: string): JwksSource {
    let j = this.sources.get(url);
    if (!j) this.sources.set(url, (j = new JwksSource(url, this.fetch, this.now)));
    return j;
  }

  /** The gate's token from the request headers, or null. */
  tokenOf(headers: Record<string, string | string[] | undefined>): string | null {
    for (const name of this.s.headers) {
      const v = headers[name];
      if (typeof v !== 'string' || !v.trim()) continue;
      if (name === 'authorization') {
        const m = /^Bearer\s+(\S+)\s*$/i.exec(v);
        if (m && looksLikeJwt(m[1])) return m[1];
        continue;
      }
      return v.trim();
    }
    return null;
  }

  /** `from` is the caller's address, for the share of signing-key lookups one address may spend (ALB). */
  async verify(headers: Record<string, string | string[] | undefined>, from = ''): Promise<GateResult> {
    const token = this.tokenOf(headers);
    if (!token) return { ok: false, present: false, reason: 'no sign-in token from the gate', status: 401 };
    try {
      return { ok: true, user: await this.check(token, from) };
    } catch (e) {
      if (e instanceof Reject) return { ok: false, present: true, reason: e.reason, status: e.status };
      return { ok: false, present: true, reason: 'token could not be verified', status: 401 };
    }
  }

  private async check(token: string, from: string): Promise<GateUser> {
    const s = this.s;
    if (token.length > MAX_TOKEN) throw new Reject('token too large');
    const parts = token.split('.');
    if (parts.length !== 3) throw new Reject('malformed token');
    const padded = s.preset === 'alb';
    const header = json(decodeSeg(parts[0], padded));
    const payload = json(decodeSeg(parts[1], padded));
    const sig = decodeSeg(parts[2], padded);
    if (header.crit !== undefined) throw new Reject('unsupported token header');

    const alg: Alg = s.preset === 'alb' || s.preset === 'iap' ? 'ES256' : 'RS256';
    if (header.alg !== alg) throw new Reject(`algorithm must be ${alg}`);
    const kid = str(header.kid);
    if (!kid || !KID_RE.test(kid)) throw new Reject('token has no usable key id');

    // Which issuer's keys: fixed per preset; for oidc chosen by the (not yet trusted) iss, then enforced.
    let key: KeyObject | null;
    let google = false;
    if (s.preset === 'alb') {
      // The cheap, pinned fields first: a token that is not for this ALB, this identity provider and this client is
      // refused here, before any key lookup is spent on the kid it names.
      const a = s.alb!;
      if (header.signer !== a.arn) throw new Reject('token was not signed by this load balancer');
      const iss = str(header.iss);
      if (a.issuers.length && (!iss || !a.issuers.includes(iss))) throw new Reject('token is from an identity provider this service does not trust');
      // The listener rule's OIDC client: the ALB writes it into the signed header as `client`.
      const client = str(header.client);
      if (a.clients.length && (!client || !a.clients.includes(client))) throw new Reject('token is for another sign-in client');
      key = await this.alb!.key(kid, from);
    }
    else if (s.preset === 'cloudflare') key = await this.jwks(s.cloudflare!.jwks).key(kid);
    else if (s.preset === 'iap') key = await this.jwks(s.iap!.jwks).key(kid);
    else {
      const iss = str(payload.iss);
      if (iss && s.entra && (iss === ENTRA_ISSUER(s.entra.tenant) || iss === ENTRA_ISSUER_V1(s.entra.tenant))) {
        key = await this.jwks(iss.startsWith('https://sts.windows.net/') ? s.entra.jwksV1 : s.entra.jwks).key(kid);
      } else if (iss && s.google && GOOGLE_ISSUERS.includes(iss)) {
        google = true;
        key = await this.jwks(s.google.jwks).key(kid);
      } else throw new Reject('token is from an issuer this service does not trust');
    }
    if (!key) throw new Reject('token is signed with an unknown key');
    if (!keyFits(key, alg)) throw new Reject('signing key does not match the algorithm');
    if (alg === 'ES256' && sig.length !== 64) throw new Reject('bad signature');
    const data = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
    const good = alg === 'ES256' ? cryptoVerify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig) : cryptoVerify('sha256', data, key, sig);
    if (!good) throw new Reject('bad signature');

    // Time
    const now = this.now() / 1000;
    const skew = s.skewS;
    const exp = num(payload.exp) ?? (s.preset === 'alb' ? num(header.exp) : null);
    if (exp === null) throw new Reject('token has no expiry');
    if (now > exp + skew) throw new Reject('sign-in expired');
    if (s.preset === 'alb' && num(header.exp) !== null && now > num(header.exp)! + skew) throw new Reject('sign-in expired');
    const nbf = num(payload.nbf);
    if (nbf !== null && now + skew < nbf) throw new Reject('token not valid yet');
    const iat = num(payload.iat);
    if (iat !== null && iat > now + skew) throw new Reject('token issued in the future');
    if (s.preset === 'iap') {
      if (iat === null) throw new Reject('token has no issue time');
      if (exp - iat > 600 + 2 * skew) throw new Reject('token lifetime too long');
    }

    const auds = Array.isArray(payload.aud) ? payload.aud.filter((a): a is string => typeof a === 'string') : typeof payload.aud === 'string' ? [payload.aud] : [];
    let user: GateUser;
    let hd: string | null = null;
    if (s.preset === 'alb') {
      const iss = str(header.iss);
      const sub = str(payload.sub);
      if (!sub) throw new Reject('token has no subject');
      if (iss && isGoogleIssuer(iss)) {
        google = true;
        // Any Google account can sign in to a Google OAuth client; only the domain or address list says which ones may use this service.
        if (!s.allowedDomains.length && !s.allowedEmails.length) throw new Reject('Google sign-in is not allowed here without AUTH_ALLOWED_DOMAINS or AUTH_ALLOWED_EMAILS', 403);
        if (payload.email_verified !== true && payload.email_verified !== 'true') throw new Reject('Google account email is not verified');
        hd = lc(str(payload.hd));
      }
      const email = lc(str(payload.email));
      const tenant = iss ? entraTenantOf(iss) : null;
      // The issuer is in the header the load balancer signed, and pinned in production.
      const org: GateOrg = google ? (hd ? { kind: 'google_domain', id: hd } : { kind: 'none' }) : tenant ? { kind: 'entra_tenant', id: tenant } : emailOrg(email);
      user = { id: idOf('alb', iss ?? '', sub), email, name: str(payload.name), issuer: google ? GOOGLE_ISSUER : tenant ? ENTRA_ISSUER(tenant) : (iss ?? ''), subject: sub, org, roles: [], guest: false };
    } else if (s.preset === 'cloudflare') {
      const c = s.cloudflare!;
      if (payload.iss !== c.issuer) throw new Reject('token is from another Cloudflare team');
      if (!auds.includes(c.aud)) throw new Reject('token is for another Access application');
      const sub = str(payload.sub) ?? str(payload.common_name);
      if (!sub) throw new Reject('token has no subject');
      const email = lc(str(payload.email));
      user = { id: idOf('cf', c.issuer, sub), email, name: str(payload.common_name), issuer: c.issuer, subject: sub, org: emailOrg(email), roles: [], guest: false };
    } else if (s.preset === 'iap') {
      const g = s.iap!;
      if (payload.iss !== IAP_ISSUER) throw new Reject('token is not from IAP');
      if (!auds.includes(g.aud)) throw new Reject('token is for another IAP resource');
      const sub = str(payload.sub);
      if (!sub) throw new Reject('token has no subject');
      hd = lc(str(payload.hd));
      user = { id: idOf('iap', sub), email: lc(str(payload.email)), name: null, issuer: IAP_ISSUER, subject: sub, org: hd ? { kind: 'google_domain', id: hd } : { kind: 'none' }, roles: [], guest: false };
    } else if (google) {
      const g = s.google!;
      if (!auds.includes(g.clientId)) throw new Reject('token is for another Google client');
      if (payload.email_verified !== true && payload.email_verified !== 'true') throw new Reject('Google account email is not verified');
      const sub = str(payload.sub);
      if (!sub) throw new Reject('token has no subject');
      hd = lc(str(payload.hd));
      if (!hd) throw new Reject('not a Google Workspace account');
      user = { id: idOf('google', sub), email: lc(str(payload.email)), name: str(payload.name), issuer: GOOGLE_ISSUER, subject: sub, org: { kind: 'google_domain', id: hd }, roles: [], guest: false };
    } else {
      const e = s.entra!;
      if (!auds.includes(e.clientId)) throw new Reject('token is for another Entra app');
      if (payload.tid !== e.tenant) throw new Reject('token is from another Entra tenant');
      const oid = str(payload.oid);
      if (!oid) throw new Reject('token has no object id (oid)');
      // idp is present only when another identity provider signed the person in (a guest); for a member it is absent or the issuer.
      const idp = str(payload.idp);
      const guest = idp !== null && idp !== str(payload.iss);
      // groups are ignored: a token can leave them out (the overage claim), so they cannot decide anything.
      user = { id: idOf('entra', e.tenant, oid), email: lc(str(payload.preferred_username) ?? str(payload.email) ?? str(payload.upn)), name: str(payload.name), issuer: ENTRA_ISSUER(e.tenant), subject: oid, org: { kind: 'entra_tenant', id: e.tenant }, roles: rolesOf(payload.roles), guest };
    }

    // Optional (Google: required) allowlist on top of the gate's own policy.
    if (s.allowedDomains.length || s.allowedEmails.length) {
      const byEmail = !!user.email && s.allowedEmails.includes(user.email);
      const domainClaim = google || (s.preset === 'iap' && hd) ? hd : domainOf(user.email);
      const byDomain = !!domainClaim && s.allowedDomains.includes(domainClaim);
      if (!byEmail && !byDomain) throw new Reject('this account is not allowed to use the service', 403);
    }
    return user;
  }
}

/** Three base64url segments starting with a JSON header: a JWT, not an API key. */
export function looksLikeJwt(s: string): boolean {
  return s.length > 20 && s.startsWith('eyJ') && /^[A-Za-z0-9_\-+/]+={0,2}\.[A-Za-z0-9_\-+/]+={0,2}\.[A-Za-z0-9_\-+/]*={0,2}$/.test(s);
}
