/**
 * Bedrock Mantle client: the `openai` SDK pointed at https://bedrock-mantle.<region>.api.aws/v1 with a
 * Bedrock API key as the bearer token. SDK retries are off; withRetry() below owns retries so the
 * policy (429 / 5xx / connection errors, full jitter, Retry-After honoured, bounded) is explicit. The
 * same policy covers the Anthropic SDK's errors (AI_PROVIDER=anthropic; 529 overloaded is a 5xx).
 */
import { APIConnectionError as AnthropicConnectionError, APIError as AnthropicAPIError, APIUserAbortError as AnthropicUserAbortError } from '@anthropic-ai/sdk';
import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from 'openai';
import type { Config } from '../config.js';
import { aiEndpointAllowed } from '../config.js';

/**
 * fetch for both model SDKs, with redirects refused. Without this an SDK follows a 307 or 308 to another origin and
 * sends the request body, which holds file text, there again: "the model client reaches only the provider's host"
 * would stop at the first hop. A redirect from a model endpoint is an error, not a detour.
 */
export const noRedirectFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): ReturnType<typeof fetch> => fetch(input, { ...init, redirect: 'error' });

export function createModelClient(config: Config): OpenAI {
  const base = config.ai.baseUrl;
  // The provider's own address, a host in AI_ALLOWED_HOSTS, or (outside production) a test double.
  if (!aiEndpointAllowed(config.ai)) {
    throw new Error('Refusing to call a non Bedrock Mantle base URL');
  }
  return new OpenAI({
    baseURL: base,
    fetch: noRedirectFetch,
    apiKey: config.ai.apiKey ?? 'missing-key',
    timeout: config.ai.timeoutMs,
    maxRetries: 0,
    defaultHeaders: { 'user-agent': `backscatter-api/${config.version}` },
  });
}

/** An HTTP error from either SDK (both carry status and Headers). */
const isHttpError = (err: unknown): err is { status?: number; headers?: unknown } => err instanceof APIError || err instanceof AnthropicAPIError;

export function isRetryable(err: unknown): boolean {
  if (err instanceof APIUserAbortError || err instanceof AnthropicUserAbortError) return false;
  if (err instanceof APIConnectionError || err instanceof AnthropicConnectionError) return true; // includes timeouts
  if (isHttpError(err)) {
    const s = err.status as number | undefined;
    return s === 408 || s === 409 || s === 429 || (typeof s === 'number' && s >= 500);
  }
  return false;
}

function retryAfterMs(err: unknown): number | null {
  if (!isHttpError(err)) return null;
  const h = err.headers as unknown as { get?: (k: string) => string | null } | undefined;
  const v = h?.get?.('retry-after-ms') ?? null;
  if (v && /^\d+(\.\d+)?$/.test(v)) return Number(v);
  const s = h?.get?.('retry-after') ?? null;
  if (s && /^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  if (s) {
    const t = Date.parse(s);
    if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  }
  return null;
}

export interface RetryOptions {
  retries: number;
  /** stop retrying (and stop waiting) when this aborts */
  signal?: AbortSignal;
  baseMs?: number;
  maxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; status: number | null }) => void;
  random?: () => number;
}

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    t.unref?.();
    function done() {
      signal?.removeEventListener('abort', done);
      clearTimeout(t);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  const base = o.baseMs ?? 500;
  const max = o.maxMs ?? 8000;
  const sleep = o.sleep ?? ((ms: number) => abortableSleep(ms, o.signal));
  const rnd = o.random ?? Math.random;
  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= o.retries || !isRetryable(err) || o.signal?.aborted) throw err;
      const cap = Math.min(max, base * Math.pow(2, attempt));
      const jitter = Math.round(rnd() * cap); // full jitter
      const hinted = retryAfterMs(err);
      const delayMs = hinted !== null ? Math.min(Math.max(hinted, jitter), 20000) : jitter;
      o.onRetry?.({ attempt: attempt + 1, delayMs, status: isHttpError(err) ? (err.status ?? null) : null });
      await sleep(delayMs);
      if (o.signal?.aborted) throw err;
      attempt++;
    }
  }
}
