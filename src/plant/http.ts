/**
 * Small JSON HTTP client for plant providers: timeouts, bounded retries with jitter, Retry-After,
 * response size limit, no redirects, and secret redaction in every message it produces.
 * Owner: locate agent.
 */

export interface HttpOptions {
  timeoutMs: number;
  retries: number;                  // extra attempts after the first (bounded)
  retryBaseMs: number;
  retryMaxMs: number;
  maxBytes: number;
  secrets: string[];                // redacted from every message (token, token in URLs)
  log?: (level: 'debug' | 'warn', msg: string) => void;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  beforeAttempt?: () => Promise<void>;  // e.g. a client-side rate limiter; runs before every attempt, retries included
}

export class HttpError extends Error {
  readonly status: number | null;
  readonly attempts: number;
  readonly retryable: boolean;
  constructor(msg: string, status: number | null, attempts: number, retryable: boolean) {
    super(msg);
    this.name = 'HttpError';
    this.status = status;
    this.attempts = attempts;
    this.retryable = retryable;
  }
}

/** Replace every secret (and its URL-encoded form) with ***. */
export function redact(s: string, secrets: string[]): string {
  let out = String(s);
  for (const sec of secrets) {
    if (!sec || sec.length < 4) continue;
    for (const v of new Set([sec, encodeURIComponent(sec), encodeURIComponent(sec).replace(/%20/g, '+')])) out = out.split(v).join('***');
  }
  return out;
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Retry-After as delay-seconds or an HTTP-date (RFC 9110), in ms; 0 when absent or unreadable. */
export function retryAfterToMs(v: string | null, now: number = Date.now()): number {
  const t = (v ?? '').trim();
  if (!t) return 0;
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) * 1000;
  const d = Date.parse(t);
  return Number.isFinite(d) ? Math.max(0, d - now) : 0;
}

async function readLimited(res: Response, maxBytes: number): Promise<string> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new HttpError(`response is ${len} bytes, over the ${maxBytes} byte limit`, res.status, 1, false);
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(`response is over the ${maxBytes} byte limit`, res.status, 1, false);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

export interface JsonResponse { status: number; body: unknown; headers: Headers; attempts: number }

export async function requestJson(url: URL, init: { method: string; headers: Record<string, string>; body?: string }, o: HttpOptions): Promise<JsonResponse> {
  const f = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rnd = o.random ?? Math.random;
  const where = redact(`${init.method} ${url.origin}${url.pathname}`, o.secrets);
  let last: HttpError | null = null;
  const attempts = Math.max(0, Math.floor(o.retries)) + 1;
  for (let a = 1; a <= attempts; a++) {
    if (o.beforeAttempt) await o.beforeAttempt();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), o.timeoutMs);
    let retryAfterMs = 0;
    try {
      const res = await f(url, { method: init.method, headers: init.headers, body: init.body, signal: ac.signal, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        throw new HttpError(`${where}: HTTP ${res.status} redirect not followed (the adapter only talks to the configured base URL)`, res.status, a, false);
      }
      if (!res.ok) {
        retryAfterMs = retryAfterToMs(res.headers.get('retry-after'));
        let snippet = '';
        try {
          snippet = (await readLimited(res, 4096)).slice(0, 200).replace(/\s+/g, ' ');
        } catch {
          snippet = '';
        }
        throw new HttpError(`${where}: HTTP ${res.status}${snippet ? ` (${redact(snippet, o.secrets)})` : ''}`, res.status, a, RETRY_STATUS.has(res.status));
      }
      const text = await readLimited(res, o.maxBytes);
      let body: unknown;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        throw new HttpError(`${where}: response is not JSON`, res.status, a, false);
      }
      return { status: res.status, body, headers: res.headers, attempts: a };
    } catch (e) {
      if (e instanceof HttpError) last = new HttpError(redact(e.message.startsWith(where) ? e.message : `${where}: ${e.message}`, o.secrets), e.status, a, e.retryable);
      else if ((e as Error)?.name === 'AbortError') last = new HttpError(`${where}: timed out after ${o.timeoutMs} ms`, null, a, true);
      else last = new HttpError(redact(`${where}: ${(e as Error)?.message ?? 'network error'}`, o.secrets), null, a, true);
    } finally {
      clearTimeout(timer);
    }
    if (!last.retryable || a >= attempts) break;
    if (retryAfterMs > o.retryMaxMs) {
      // the server asked for a longer wait than this client will sleep: stop instead of retrying early
      last = new HttpError(`${last.message}; the server asks to wait ${Math.ceil(retryAfterMs / 1000)} s (Retry-After), longer than this client waits, so it stopped`, last.status, a, false);
      break;
    }
    const backoff = Math.min(o.retryMaxMs, o.retryBaseMs * 2 ** (a - 1)) * (0.5 + rnd());
    const wait = Math.min(o.retryMaxMs, Math.max(backoff, retryAfterMs));
    o.log?.('warn', `${last.message}; retry ${a} of ${attempts - 1} in ${Math.round(wait)} ms`);
    await sleep(wait);
  }
  const err = last as HttpError;
  throw new HttpError(`${err.message}${attempts > 1 ? ` (after ${err.attempts} attempt${err.attempts > 1 ? 's' : ''})` : ''}`, err.status, err.attempts, err.retryable);
}
