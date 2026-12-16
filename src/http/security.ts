/**
 * HTTP security helpers: API key extraction, per-key token bucket, auth-failure throttle, CORS and
 * security headers.
 */
import type { Config } from '../config.js';
import { isLoopbackHost } from '../config.js';

export function presentedKey(headers: Record<string, string | string[] | undefined>): string | null {
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const m = /^Bearer\s+([^\s]+)\s*$/i.exec(auth);
    if (m) return m[1];
  }
  const x = headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();
  return null;
}

/**
 * The key a client address is limited by: an IPv4 address as it is (an IPv4-mapped IPv6 address as its IPv4 address), an
 * IPv6 address by its /64, the block one subscriber or host is usually given, so one client cannot take a new bucket per
 * address of its block. Anything else as it is.
 */
export function addressKey(addr: string): string {
  let a = addr.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (!a.includes(':')) return a;
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (v4) return v4[1];
  const halves = a.split('::');
  if (halves.length > 2) return a;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if ([...left, ...right].some((g) => g === '')) return a;
  const groups = halves.length === 2 ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  const head = groups.slice(0, 4);
  if (head.length < 4 || head.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return a;
  return head.map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** Most buckets a limiter keeps: past it, the one used longest ago is dropped (it starts full again if it comes back). */
export const RATE_LIMITER_MAX_KEYS = 50_000;

/** Simple in-memory token bucket keyed by API key id (or client address when auth is off), at most `maxKeys` buckets. */
export class RateLimiter {
  /** in least recently used order: a bucket moves to the end when it is used */
  private buckets = new Map<string, { tokens: number; at: number }>();
  private lastSweep = 0;
  constructor(
    private perMin: number,
    private burst: number,
    private now: () => number = () => Date.now(),
    private maxKeys = RATE_LIMITER_MAX_KEYS,
  ) {}

  take(key: string, cost = 1): { ok: boolean; retryAfterS: number; remaining: number } {
    const t = this.now();
    const rate = this.perMin / 60000; // tokens per ms
    let b = this.buckets.get(key);
    if (b) this.buckets.delete(key);
    else {
      b = { tokens: this.burst, at: t };
      while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value as string);
    }
    this.buckets.set(key, b);
    b.tokens = Math.min(this.burst, b.tokens + (t - b.at) * rate);
    b.at = t;
    if (t - this.lastSweep > 60000) this.sweep(t);
    if (b.tokens >= cost) {
      b.tokens -= cost;
      return { ok: true, retryAfterS: 0, remaining: Math.floor(b.tokens) };
    }
    const need = cost - b.tokens;
    return { ok: false, retryAfterS: Math.max(1, Math.ceil(need / rate / 1000)), remaining: 0 };
  }

  /** How many buckets are kept (for tests). */
  size(): number {
    return this.buckets.size;
  }

  /** Whether `cost` tokens are there for `key` now, without taking them (a key never seen has a full bucket). */
  peek(key: string, cost = 1): { ok: boolean; retryAfterS: number } {
    const b = this.buckets.get(key);
    if (!b) return { ok: true, retryAfterS: 0 };
    const rate = this.perMin / 60000;
    const tokens = Math.min(this.burst, b.tokens + (this.now() - b.at) * rate);
    if (tokens >= cost) return { ok: true, retryAfterS: 0 };
    return { ok: false, retryAfterS: Math.max(1, Math.ceil((cost - tokens) / rate / 1000)) };
  }

  private sweep(t: number): void {
    this.lastSweep = t;
    for (const [k, b] of this.buckets) if (t - b.at > 10 * 60000) this.buckets.delete(k);
  }
}

/**
 * Request bodies being received or held, in bytes, per key and in total. A request reserves its Content-Length (at most
 * its route's limit), or the route's whole limit when it sends none (chunked), before its body is read, and gives it back
 * when its response ends or its connection closes. A body is always let in when its key (or the whole server) holds no
 * other, so a body at its route's limit is never refused only for being larger than a budget. A small body (at most
 * `smallBytes`: a JSON ask, an MCP call without a file) is let in whatever the total says, so a few slow uploads cannot
 * hold back everyone's small requests; it still counts, and its key's own budget still applies.
 */
export class BodyBudget {
  private byKey = new Map<string, number>();
  private total = 0;

  constructor(private readonly o: { totalBytes: number; perKeyBytes: number; smallBytes?: number }) {
    if (!(o.totalBytes > 0 && o.perKeyBytes > 0)) throw new RangeError('body budget: totalBytes and perKeyBytes must be positive');
  }

  /**
   * Why `key` may not hold `n` more bytes beside `own` it holds already for the same body (0 for a new one), or null when
   * it may: the key's own budget unless the body is all the key holds, then the total unless the body is all the server
   * holds or is small.
   */
  private refusal(key: string, own: number, n: number): 'key' | 'total' | null {
    const mine = this.byKey.get(key) ?? 0;
    if (mine - own > 0 && mine + n > this.o.perKeyBytes) return 'key';
    if (this.total - own > 0 && this.total + n > this.o.totalBytes && own + n > (this.o.smallBytes ?? 0)) return 'total';
    return null;
  }

  private add(key: string, n: number): void {
    const left = (this.byKey.get(key) ?? 0) + n;
    if (left <= 0) this.byKey.delete(key);
    else this.byKey.set(key, left);
    this.total += n;
  }

  /**
   * Reserve `bytes` for `key`: a release function (safe to call more than once) and grow (a body whose size was not known
   * reserves more as it arrives, by the same rules), or which budget is spent.
   */
  take(key: string, bytes: number): { ok: true; release: () => void; grow: (more: number) => 'key' | 'total' | null } | { ok: false; why: 'key' | 'total' } {
    let own = Math.max(0, Math.ceil(bytes));
    const why = this.refusal(key, 0, own);
    if (why) return { ok: false, why };
    this.add(key, own);
    let held = true;
    return {
      ok: true,
      release: () => {
        if (!held) return;
        held = false;
        this.add(key, -own);
      },
      grow: (more: number) => {
        const n = Math.max(0, Math.ceil(more));
        if (!held) return null;
        const no = this.refusal(key, own, n);
        if (no) return no;
        this.add(key, n);
        own += n;
        return null;
      },
    };
  }

  /** Bytes held now, for one key or in all (for tests and the memory notes). */
  held(key?: string): number {
    return key === undefined ? this.total : (this.byKey.get(key) ?? 0);
  }
}

export const JSON_CSP ="default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export function securityHeaders(config: Config): Record<string, string> {
  const h: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    'x-robots-tag': 'noindex, nofollow',
    'cache-control': 'no-store',
  };
  if (config.environment === 'production') h['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  return h;
}

export function corsHeaders(config: Config, origin: string | undefined): Record<string, string> | null {
  if (!origin || !config.corsOrigins.includes(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    vary: 'Origin',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS', // PATCH: /v1/admin/people/:personId
    'access-control-allow-headers': 'authorization, content-type, x-api-key, x-request-id, x-terms-version, x-file-name, mcp-protocol-version, mcp-session-id, last-event-id',
    'access-control-expose-headers': 'x-request-id, x-client-request-id, retry-after, mcp-session-id, x-expected-length-m',
    'access-control-max-age': '600',
  };
}

/**
 * Without a key (AUTH_MODE=disabled, local or lan) the service must only answer to Host names it knows, so a
 * web page on another site cannot reach it through DNS rebinding: loopback names, plus LAN_HOSTS in lan mode.
 * ALLOW_INSECURE relaxes this for `disabled` only; `local` and `lan` always enforce it.
 */
export function hostAllowed(config: Config, hostHeader: string | undefined): boolean {
  const mode = config.auth.mode;
  if (mode !== 'disabled' && mode !== 'local' && mode !== 'lan') return true;
  if (mode === 'disabled' && config.allowInsecure) return true;
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else host = host.replace(/:\d+$/, '');
  return isLoopbackHost(host) || (mode === 'lan' && config.auth.lanHosts.includes(host));
}

/**
 * AUTH_MODE=local: the TCP peer must be this machine: loopback, or the private address a container
 * runtime uses to forward a port published on the host (Docker Desktop, a Linux bridge). A public address
 * means the port is reachable from outside, which local mode must never serve. AUTH_MODE=lan uses the same
 * test for "a device on the home network": loopback, RFC 1918, link-local and IPv6 unique-local addresses.
 */
export function peerIsLocal(addr: string | undefined): boolean {
  if (!addr) return false;
  let a = addr.toLowerCase();
  if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice(7);
  if (a === '::1') return true;
  if (a.includes(':')) return /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return false;
  const [o1, o2] = [Number(m[1]), Number(m[2])];
  return o1 === 127 || o1 === 10 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 169 && o2 === 254);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * True when a state-changing request comes from another site's page. Used wherever the browser sends the
 * credential by itself (no key: local / disabled; a gate's session cookie: proxy), so a page on another
 * site cannot upload, locate or ask on the user's behalf. Sec-Fetch-Site decides when the browser sends it;
 * otherwise Origin must match the Host (or an allowed CORS origin). Requests with neither header come from
 * scripts and the CLI, not from a browser page, and pass.
 */
export function crossSiteWrite(config: Config, method: string, headers: Record<string, string | string[] | undefined>): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return false;
  const sfs = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'].toLowerCase() : null;
  const origin = typeof headers['origin'] === 'string' ? headers['origin'] : null;
  if (sfs === 'same-origin' || sfs === 'none') return false;
  if (origin && origin !== 'null' && config.corsOrigins.includes(origin)) return false;
  if (sfs) return true;
  if (origin === null) return false;
  if (origin === 'null') return true;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return true;
  }
  const hosts = [headers['host'], config.trustProxy ? headers['x-forwarded-host'] : undefined]
    .filter((h): h is string => typeof h === 'string')
    .flatMap((h) => h.split(','))
    .map((h) => h.trim().toLowerCase());
  return !hosts.includes(host);
}
