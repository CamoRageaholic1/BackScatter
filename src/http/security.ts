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

/** Simple in-memory token bucket keyed by API key id (or client address when auth is off). */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private lastSweep = 0;
  constructor(
    private perMin: number,
    private burst: number,
    private now: () => number = () => Date.now(),
  ) {}

  take(key: string, cost = 1): { ok: boolean; retryAfterS: number; remaining: number } {
    const t = this.now();
    const rate = this.perMin / 60000; // tokens per ms
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.burst, at: t };
      this.buckets.set(key, b);
    }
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

  private sweep(t: number): void {
    this.lastSweep = t;
    for (const [k, b] of this.buckets) if (t - b.at > 10 * 60000) this.buckets.delete(k);
  }
}

export const JSON_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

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
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, x-request-id, x-file-name, mcp-protocol-version, mcp-session-id, last-event-id',
    'access-control-expose-headers': 'x-request-id, retry-after, mcp-session-id',
    'access-control-max-age': '600',
  };
}

/**
 * With auth disabled the service must only answer to loopback Host names, so a web page on another
 * site cannot reach it through DNS rebinding.
 */
export function hostAllowed(config: Config, hostHeader: string | undefined): boolean {
  if (config.auth.mode !== 'disabled' || config.allowInsecure) return true;
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else host = host.replace(/:\d+$/, '');
  return isLoopbackHost(host);
}
