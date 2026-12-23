/**
 * Environment configuration, validated with zod. Every setting the service reads comes through here.
 * Secrets (API_KEYS, BEDROCK_API_KEY, ANTHROPIC_API_KEY, DATABASE_URL; each also from a mounted file via its _FILE twin) are never logged: use redactedConfig() for anything printed.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { albKeysBase, cloudflareIssuer, cloudflareJwks, ENTRA_ISSUER, ENTRA_JWKS, ENTRA_JWKS_V1, entraTenantOf, GATE_HEADERS, GOOGLE_JWKS, IAP_ISSUER, isGoogleIssuer, IAP_JWKS, type GatePreset, type GateSettings } from './http/gate.js';
import { ADMIN_SCOPE, type AdminRule, type RoleSettings } from './roles.js';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Units } from './units.js';

export type Environment = 'development' | 'production';

/**
 * Per-key scopes: read (status, own traces, grading, exports), locate (upload, labels, hand-added events, MCP tools; the name
 * is kept so existing keys keep working), ask (the AI agent). This list is the DEFAULT: an unscoped key, the no-key modes and
 * a signed-in member get all of it. So `admin` is not in it and must never be (src/roles.ts): it is granted only explicitly.
 */
export const SCOPES = ['read', 'locate', 'ask'] as const;
/** Every scope there is: the defaults plus `admin`, which an API key gets only with an explicit `:admin`. */
export const ALL_SCOPES = [...SCOPES, ADMIN_SCOPE] as const;
export type Scope = (typeof ALL_SCOPES)[number];

/**
 * TRUST_PROXY: false (read nothing from X-Forwarded-*), true (trust every hop: the client address is the
 * left-most X-Forwarded-For entry, which the client chooses), a number (how many proxies sit in front: the
 * address is the entry that many hops from this server), or a list of trusted proxy addresses or ranges.
 */
export type TrustProxy = boolean | number | string[];

/** The TRUST_PROXY setting in words, for the startup log line. */
export function describeTrustProxy(t: TrustProxy): string {
  if (t === false) return 'off (X-Forwarded-For is not read)';
  if (t === true) return 'all hops (the left-most X-Forwarded-For entry, which the client chooses)';
  if (typeof t === 'number') return `${t} proxy hop${t === 1 ? '' : 's'}, from a private or loopback peer`;
  return `proxies in ${t.join(', ')}`;
}

export interface Config {
  version: string;
  port: number;
  host: string;
  environment: Environment;
  allowInsecure: boolean;
  /** AUTH_KEYS_URL is in effect: the gate fetches signing keys from a test double (never in production). */
  testEndpoints: boolean;
  trustProxy: TrustProxy;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  auth: {
    /**
     * apikey: API_KEYS. proxy: signed in by a gate (Entra ID / Google via ALB, Cloudflare Access, IAP,
     * oauth2-proxy, App Service), API_KEYS optional for scripts and MCP. local: no key, this machine only.
     * lan: no key, devices on the home network only, at the LAN_HOSTS names. disabled: no key, loopback only
     * (development).
     */
    mode: 'apikey' | 'disabled' | 'proxy' | 'local' | 'lan';
    /** AUTH_MODE=lan: the Host names (lower case, no port) the service answers to besides localhost. */
    lanHosts: string[];
    gate: GateSettings | null;
    /** sha256 digests of the configured keys (the plain keys are not kept). */
    keyHashes: Buffer[];
    keyIds: string[];
    /** scopes per key, same order as keyHashes (a key without ":scopes" gets all of them) */
    keyScopes: Scope[][];
    /** Role settings given outside AUTH_MODE=proxy, where they do nothing: named in a startup warning (src/http/startup.ts). */
    ignoredRoleSettings: string[];
  };
  /** feet or meters for server-written text when a request does not say (DEFAULT_UNITS) */
  defaultUnits: Units;
  maxUploadMb: number;
  maxUploadBytes: number;
  /** Node's limits on one HTTP request (REQUEST_TIMEOUT_MS: all of it must arrive) and on an idle socket (CONNECTION_TIMEOUT_MS). */
  http: { requestTimeoutMs: number; connectionTimeoutMs: number };
  traceTtlMs: number;
  traceMax: number;
  traceMaxBytes: number;
  traceMaxPerKey: number;
  persistDir: string | null;
  /**
   * DATABASE_URL (or DATABASE_URL_FILE) and the DB_* settings, or null when no database is configured: then the service
   * keeps its traces as it always has (memory, or PERSIST_DIR). With one, the HTTP service keeps people, keys and traces
   * in PostgreSQL and the files under BLOB_DIR (src/db/backbone.ts). The local entry points (the CLI, MCP over stdio, the
   * eval) keep their traces in memory either way; `bsx db` uses only the connection.
   */
  database: DatabaseSettings | null;
  /**
   * Where this process keeps its traces: the database (the HTTP service with DATABASE_URL), disk (PERSIST_DIR) or memory.
   * The local entry points (the CLI, MCP over stdio, the eval) never use the database.
   */
  traceStore: 'memory' | 'disk' | 'database';
  /**
   * Trace store settings that do nothing in this setup, named in a startup warning: without a database, the database-only
   * ones (ORG_SLUG, DB_MIGRATE, BLOB_DIR, TRACE_RETENTION_DAYS, TRACE_QUOTA_PER_PERSON, TRACE_BYTES_PER_PERSON, PEOPLE_MAX,
   * STATS_PER_PERSON, STATS_RAW_DAYS, STATS_DAILY_DAYS);
   * with one, TRACE_MAX,
   * the memory store's own cap.
   */
  ignoredStoreSettings: string[];
  /** PUBLIC_URL: the https origin people open (no path), or null. Used for the Canonical line of /.well-known/security.txt. */
  publicUrl: string | null;
  /**
   * Who offers this copy of BackScatteR, for the terms of use and the Legal dialog (LEGAL_NAME, default CamoZeroDay) and
   * where to write about the terms, a person's data or a security problem (CONTACT_EMAIL, also the Contact line of
   * /.well-known/security.txt). Plain text, checked at startup, so neither can carry markup into the page.
   */
  legal: { name: string; contact: string };
  /**
   * The analysis worker pool (src/tools/analyze-pool.ts): uploads, reloads of persisted traces and cable batches. Per key at
   * most perKey jobs in flight and runningPerKey running (workers - 1, at least 1, so one key cannot hold every worker; in
   * the no-key modes, where everyone is one owner, every worker).
   */
  analyze: { workers: number; timeoutMs: number; queue: number; perKey: number; runningPerKey: number };
  /**
   * The measure worker pool (src/tools/measure-pool.ts), in jobs of one tool each: as many workers as the analysis pool
   * (ANALYZE_WORKERS; no settings of its own), MEASURE_QUEUE_PER x ANALYZE_QUEUE jobs waiting, and the fixed
   * MEASURE_TIMEOUT_MS per tool. Per key (or signed-in account): MEASURE_PER_KEY_PER x ANALYZE_PER_KEY jobs in flight,
   * workers - 1 running (at least 1), turns by key, and the MEASURE_WORK budget. In the no-key modes (local, lan,
   * disabled) everyone is the one owner `anon`, and a local process (the CLI, the stdio MCP server) is one person, so
   * there is no person to be fair between: no per-owner cap beyond the
   * queue, every worker, turns by request (a light request runs between a heavy one's tools) and no work budget.
   */
  measure: { workers: number; timeoutMs: number; deadlineMs: number; queue: number; perKey: number | null; runningPerKey: number; fairBy: 'owner' | 'request'; work: { perMinUnits: number; burstUnits: number } | null };
  ask: { deadlineMs: number; maxConcurrent: number; maxPerKey: number };
  /**
   * Request bodies held at once (POST /v1/traces, /v1/ask, /mcp), in bytes, checked from Content-Length before a body is read
   * (src/http/app.ts, BodyBudget): BODY_IN_FLIGHT x MAX_UPLOAD_MB in all (503 busy beyond) and BODY_IN_FLIGHT_PER_KEY x
   * MAX_UPLOAD_MB per key (429 too_many_uploads beyond). A body without Content-Length counts at its route's limit. A
   * counted body that delivers less than BODY_MIN_KB_PER_S on average over the last BODY_STALL_MS (`minBytesPerS`, in
   * bytes; 0: nothing at all over it) is dropped (408 body_stalled) and its share given back.
   */
  bodies: { totalBytes: number; perKeyBytes: number; stallMs: number; minBytesPerS: number };
  auditLog: string | null;
  /** SHUTDOWN_DEADLINE_MS, or the longest request plus 20 s when unset */
  shutdownDeadlineMs: number;
  /**
   * The longest a request can run (the CONNECTION_TIMEOUT_MS floor): the longest AI deadline plus the analysis queue and time,
   * or a measurement's queue and time when that is longer.
   */
  longestRequestMs: number;
  /** AUDIT_REQUIRED: refuse the requests that must be audited while the audit file cannot be written */
  auditRequired: boolean;
  ai: {
    provider: 'bedrock_mantle' | 'anthropic' | 'off';
    /** the selected provider's base URL, key and model (Bedrock Mantle's unless AI_PROVIDER=anthropic) */
    baseUrl: string;
    apiKey: string | null;
    model: string;
    api: 'chat' | 'responses';
    maxSteps: number;
    timeoutMs: number;
    retries: number;
    allowNonAws: boolean;
    /** AI_ALLOWED_HOSTS: the only hosts besides the provider's own that the model client may reach (https only). */
    allowedHosts: string[];
    /** Production: the Anthropic base URL must be api.anthropic.com or an allowed host. Bedrock Mantle is always pinned. */
    pinHost: boolean;
    reasoningEffort: 'low' | 'medium' | 'high';
    maxOutputTokens: number;
    /**
     * The AI second opinion (POST /v1/traces/:id/review): advisory only, Anthropic only, off unless
     * REVIEW_ENABLED=true. The model is ANTHROPIC_REVIEW_MODEL (default claude-opus-5-6, whatever ANTHROPIC_MODEL is).
     */
    review: { enabled: boolean; model: string; deadlineMs: number; effort: 'low' | 'medium' | 'high' };
  };
  mcpFileRoot: string | null;
  corsOrigins: string[];
  rateLimit: { perMin: number; burst: number };
}

/**
 * How to reach PostgreSQL. The connection string is a secret (it usually holds a password): it is kept behind a function,
 * so printing, logging or serializing the configuration cannot include it, and redactedConfig says only that a database
 * is configured.
 */
export interface DatabaseSettings {
  connectionString: () => string;
  /** DB_POOL_MAX: connections per instance (default 5). */
  poolMax: number;
  /** DB_CONNECT_TIMEOUT_MS (default 5000). */
  connectTimeoutMs: number;
  /** DB_STATEMENT_TIMEOUT_MS: the server stops a statement after this long (default 5000). */
  statementTimeoutMs: number;
  /**
   * DB_SSL: verify-full (TLS, the server's certificate and name checked), require (TLS, the certificate not checked) or
   * off (no TLS). Unset: verify-full, or off when the host is loopback or a unix socket (`local`).
   */
  ssl: 'verify-full' | 'require' | 'off';
  /** The database host is a loopback address or a unix socket: the connection does not leave this machine. */
  local: boolean;
  /** DB_SSL_CA_FILE: the certificate authority to check the server against (the RDS bundle), as PEM text; null for Node's own list. */
  sslCa: string | null;
  /** ORG_SLUG: the organization this deployment's people, keys and traces belong to (default `default`). */
  orgSlug: string;
  /**
   * DB_MIGRATE: check (the default: refuse to start while a migration is pending; run `bsx db migrate` as its own job) or
   * auto (apply pending migrations at startup, under the migration lock: one instance, Compose).
   */
  migrate: 'check' | 'auto';
  /** BLOB_DIR: the folder the trace files are kept in (absolute). Null only for the local entry points, which keep no files. */
  blobDir: string | null;
  /** TRACE_RETENTION_DAYS: a stored trace is deleted this many days after its last upload (default 365). */
  retentionDays: number;
  /** TRACE_QUOTA_PER_PERSON: the most traces one person or key keeps; one more upload is refused, nothing is dropped (default 2000). */
  quotaPerPerson: number;
  /**
   * TRACE_BYTES_PER_PERSON: the most bytes of trace files one person or key keeps (the sum of their stored traces' file
   * sizes); an upload past it is refused, nothing is dropped (default 2 GiB). 0: no byte limit.
   */
  bytesPerPerson: number;
  /** PEOPLE_MAX: the most people the organization records; a new person past it is refused at sign-in (default 10000). */
  peopleMax: number;
  /**
   * STATS_PER_PERSON: usage statistics name the principal (person or key) of each event (default false: counts for the
   * organization only, and the admin routes refuse by=person). src/db/usage.ts.
   */
  statsPerPerson: boolean;
  /** STATS_RAW_DAYS: raw usage events are deleted this many days after they were written (default 90). */
  statsRawDays: number;
  /** STATS_DAILY_DAYS: daily usage counts are deleted this many days after their day (default 730). */
  statsDailyDays: number;
}

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super('Invalid configuration:\n  - ' + issues.join('\n  - '));
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const ANTHROPIC_HOST = 'api.anthropic.com';
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-6';
export const DEFAULT_BEDROCK_BASE_URL = 'https://bedrock-mantle.us-east-1.api.aws/v1';
/** https://bedrock-mantle.<region>.api.aws/v1 (the SDK's /openai/v1 alias on the same host is also accepted). */
export const BEDROCK_MANTLE_URL_RE = /^https:\/\/bedrock-mantle\.[a-z]{2}(?:-[a-z]+)+-\d{1,2}\.api\.aws(?:\/openai)?\/v1\/?$/;

const boolStr = (dflt: boolean) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return dflt;
      if (['1', 'true', 'yes', 'on'].includes(v)) return true;
      if (['0', 'false', 'no', 'off'].includes(v)) return false;
      ctx.addIssue({ code: 'custom', message: 'expected true or false' });
      return z.NEVER;
    });

const PROXY_NAMES = ['loopback', 'linklocal', 'uniquelocal'];
/** One TRUST_PROXY list entry: an IP address, an address with a prefix length (10.0.0.0/8), or loopback / linklocal / uniquelocal. */
function validProxyEntry(x: string): boolean {
  if (PROXY_NAMES.includes(x)) return true;
  const m = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(x);
  if (!m) return false;
  const v = isIP(m[1]);
  if (!v) return false;
  return m[2] === undefined || Number(m[2]) <= (v === 4 ? 32 : 128);
}

/** TRUST_PROXY: true / false, a hop count (1 to 32), or a comma separated list of trusted proxy addresses or ranges. */
const trustProxyStr = z
  .string()
  .trim()
  .toLowerCase()
  .optional()
  .transform((v, ctx): TrustProxy => {
    if (v === undefined || v === '') return false;
    if (['true', 'yes', 'on'].includes(v)) return true;
    if (['false', 'no', 'off', '0'].includes(v)) return false;
    if (/^\d+$/.test(v)) {
      const n = Number(v);
      if (n >= 1 && n <= 32) return n;
      ctx.addIssue({ code: 'custom', message: 'a hop count must be 1 to 32' });
      return z.NEVER;
    }
    const list = v.split(',').map((x) => x.trim()).filter(Boolean);
    const bad = list.find((x) => !validProxyEntry(x));
    if (list.length === 0 || bad !== undefined) {
      ctx.addIssue({ code: 'custom', message: `expected true, false, a hop count (1 to 32) or a list of proxy addresses or ranges like 10.0.0.0/8${bad !== undefined ? `, not "${bad}"` : ''}` });
      return z.NEVER;
    }
    return list;
  });

/** Docker Compose reads `NAME=   # words` as the value `# words`. */
const COMMENT_AS_VALUE = 'expected an integer, and it holds a comment. Docker Compose takes a comment after an empty "NAME=" as the value: put the comment on a line of its own in .env, or delete it';

const intStr = (dflt: number, min: number, max: number) =>
  z
    .string()
    .trim()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return dflt;
      if (!/^-?\d+$/.test(v)) {
        ctx.addIssue({ code: 'custom', message: v.startsWith('#') ? COMMENT_AS_VALUE : 'expected an integer' });
        return z.NEVER;
      }
      const n = Number(v);
      if (n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `expected ${min} to ${max}` });
        return z.NEVER;
      }
      return n;
    });

const optStr = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? null : v.trim()));

const listStr = z
  .string()
  .optional()
  .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean));

const EnvSchema = z.object({
  PORT: intStr(8080, 1, 65535),
  HOST: z.string().trim().optional().transform((v) => v || '127.0.0.1'),
  // Unset is not the same as development: with a HOST that is not loopback, an unset ENVIRONMENT is refused (see loadConfig).
  ENVIRONMENT: z.enum(['development', 'production']).optional(),
  AUTH_MODE: z.enum(['apikey', 'disabled', 'proxy', 'local', 'lan']).optional().default('apikey'),
  LAN_HOSTS: listStr,
  AUTH_PROXY: z.enum(['alb', 'cloudflare', 'iap', 'oidc']).optional(),
  AUTH_PROXY_HEADER: listStr,
  AUTH_ALLOWED_DOMAINS: listStr,
  AUTH_ALLOWED_EMAILS: listStr,
  AUTH_USER_SCOPES: optStr,
  AUTH_ADMINS: listStr,
  AUTH_ADMIN_ROLE: optStr,
  AUTH_DEFAULT_ROLE: optStr,
  AUTH_ALB_ARN: optStr,
  AUTH_ALB_ISSUER: listStr,
  AUTH_ALB_CLIENT_ID: listStr,
  AUTH_CF_TEAM: optStr,
  AUTH_CF_AUD: optStr,
  AUTH_IAP_AUDIENCE: optStr,
  AUTH_ENTRA_TENANT_ID: optStr,
  AUTH_ENTRA_CLIENT_ID: optStr,
  AUTH_GOOGLE_CLIENT_ID: optStr,
  AUTH_ALLOW_TEST_ENDPOINTS: boolStr(false),
  AUTH_KEYS_URL: optStr,
  ALLOW_INSECURE: boolStr(false),
  TRUST_PROXY: trustProxyStr,
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional().default('info'),
  API_KEYS: optStr,
  API_KEYS_FILE: optStr,
  MAX_UPLOAD_MB: intStr(20, 1, 200),
  // All of one request must arrive within REQUEST_TIMEOUT_MS (a 20 MB file needs about 0.6 Mbit/s at the default).
  // An idle socket is closed after CONNECTION_TIMEOUT_MS; unset or 0 is the longest model deadline plus the analysis queue and time plus 30 s, at least 120 s.
  REQUEST_TIMEOUT_MS: intStr(300000, 1000, 3600000),
  CONNECTION_TIMEOUT_MS: intStr(0, 0, 3600000),
  DEFAULT_UNITS: z.string().trim().optional().transform((v) => (v ? v.toLowerCase() : 'ft')).pipe(z.enum(['ft', 'm'])),
  TRACE_TTL_MIN: intStr(60, 1, 7 * 24 * 60),
  TRACE_MAX: intStr(200, 1, 100000),
  TRACE_MAX_MB: intStr(512, 16, 65536),
  TRACE_MAX_PER_KEY: intStr(200, 1, 100000),
  PERSIST_DIR: optStr,
  DATABASE_URL: optStr,
  DATABASE_URL_FILE: optStr,
  DB_POOL_MAX: intStr(5, 1, 100),
  DB_CONNECT_TIMEOUT_MS: intStr(5000, 100, 120000),
  DB_STATEMENT_TIMEOUT_MS: intStr(5000, 100, 600000),
  DB_SSL: z.enum(['verify-full', 'require', 'off']).optional(),
  DB_SSL_CA_FILE: optStr,
  DB_ALLOW_INSECURE_TLS: boolStr(false),
  ORG_SLUG: optStr,
  DB_MIGRATE: z.enum(['check', 'auto']).optional(),
  BLOB_DIR: optStr,
  TRACE_RETENTION_DAYS: intStr(365, 1, 3650),
  // At most LIST_MAX_DB (src/http/app.ts), so the list always shows every trace a person keeps and they can delete any of it.
  TRACE_QUOTA_PER_PERSON: intStr(2000, 1, 10000),
  // Bytes; 0 switches it off. At most 1 TiB.
  TRACE_BYTES_PER_PERSON: intStr(2 * 1024 ** 3, 0, 1024 ** 4),
  PEOPLE_MAX: intStr(10000, 1, 10000000),
  STATS_PER_PERSON: boolStr(false),
  STATS_RAW_DAYS: intStr(90, 1, 3650),
  STATS_DAILY_DAYS: intStr(730, 1, 3650),
  ANALYZE_WORKERS: intStr(2, 1, 32),
  ANALYZE_TIMEOUT_MS: intStr(10000, 500, 120000),
  ANALYZE_QUEUE: intStr(16, 1, 1000),
  ANALYZE_PER_KEY: intStr(4, 1, 1000),
  AGENT_DEADLINE_MS: intStr(90000, 5000, 900000),
  ASK_MAX_CONCURRENT: intStr(4, 1, 1000),
  ASK_MAX_PER_KEY: intStr(2, 1, 1000),
  // Request bodies held at once, in uploads of MAX_UPLOAD_MB each: in all, and per key (src/http/app.ts, BodyBudget).
  BODY_IN_FLIGHT: intStr(8, 1, 1000),
  BODY_IN_FLIGHT_PER_KEY: intStr(2, 1, 1000),
  // The window a counted body's progress is judged over: one that sends nothing for this long is dropped (408) and its
  // share given back, and so is one that sends less than BODY_MIN_KB_PER_S on average over it.
  BODY_STALL_MS: intStr(30000, 1000, 300000),
  // The least a counted body must deliver, in KB (1024 bytes) a second averaged over BODY_STALL_MS, or it is dropped (408):
  // a body that trickles cannot hold its share until REQUEST_TIMEOUT_MS. 16 is a quarter of a phone uploading at 64 KB/s.
  // 0 switches the floor off (then only a body that sends nothing for BODY_STALL_MS is dropped).
  BODY_MIN_KB_PER_S: intStr(16, 0, 10240),
  AUDIT_LOG: optStr,
  // After SIGTERM or SIGINT: how long running requests may finish before open asks and reviews are aborted and the process exits.
  // Unset or 0: the longest request (AGENT_DEADLINE_MS 90 s + analysis queue and time 90 s = 180 s by default) + 20 s = 200 s, which
  // fits the EKS grace period (240 s after SIGTERM; docs/operations.md, Stopping).
  SHUTDOWN_DEADLINE_MS: intStr(0, 0, 600000),
  // true: while the audit file cannot be written for 30 s, requests that must be audited are refused (503 audit_unavailable).
  // false (default): keep serving; every record goes to standard output marked audit_degraded meanwhile.
  AUDIT_REQUIRED: boolStr(false),
  AI_PROVIDER: z.enum(['bedrock_mantle', 'anthropic', 'off']).optional().default('off'),
  BEDROCK_MANTLE_BASE_URL: z.string().trim().optional().transform((v) => v || DEFAULT_BEDROCK_BASE_URL),
  BEDROCK_API_KEY: optStr,
  BEDROCK_API_KEY_FILE: optStr,
  BEDROCK_MODEL: z.string().trim().optional().transform((v) => v || 'openai.gpt-oss-20b'),
  ANTHROPIC_API_KEY: optStr,
  ANTHROPIC_API_KEY_FILE: optStr,
  ANTHROPIC_BASE_URL: optStr,
  ANTHROPIC_MODEL: z.string().trim().optional().transform((v) => v || DEFAULT_ANTHROPIC_MODEL),
  AGENT_API: z.enum(['chat', 'responses']).optional().default('chat'),
  AGENT_MAX_STEPS: intStr(8, 2, 30),
  AGENT_TIMEOUT_MS: intStr(30000, 1000, 600000),
  AGENT_RETRIES: intStr(3, 0, 8),
  AGENT_ALLOW_NON_AWS: boolStr(false),
  AI_ALLOWED_HOSTS: listStr,
  AGENT_REASONING_EFFORT: z.enum(['low', 'medium', 'high']).optional().default('low'),
  AGENT_MAX_OUTPUT_TOKENS: intStr(4096, 256, 65536),
  REVIEW_ENABLED: boolStr(false),
  ANTHROPIC_REVIEW_MODEL: optStr,
  REVIEW_DEADLINE_MS: intStr(60000, 5000, 600000),
  REVIEW_EFFORT: z.enum(['low', 'medium', 'high']).optional().default('medium'),
  MCP_FILE_ROOT: optStr,
  CORS_ORIGINS: listStr,
  PUBLIC_URL: optStr,
  LEGAL_NAME: optStr,
  CONTACT_EMAIL: optStr,
  RATE_LIMIT_PER_MIN: intStr(120, 1, 100000),
  RATE_LIMIT_BURST: intStr(60, 1, 100000),
});

/** What one request costs the rate limiter, by route (the limiter takes this many tokens per request). */
export const RATE_COST = { review: 6, ask: 5, cable: 4, heavy: 2, default: 1 } as const;
/** The smallest RATE_LIMIT_BURST that lets the costliest route through at all. */
export const MIN_RATE_BURST = Math.max(...Object.values(RATE_COST));

/**
 * The hard timeout of one measure job (src/tools/measure-pool.ts), fixed in code. A job is one tool of a request (a
 * request of 8 is 8 jobs), under its tool's work budget (src/measure/measure.ts, MEASURE_LIMITS): the most an honest job
 * can do is 1,400 M work units, about 1.45 s on the 2024 laptop the units were measured on. Measured on a loaded machine
 * (load 16 to 21), the heaviest tool took 1.5 s alone and 2.15 s with both workers busy; a machine twice as slow and as
 * busy would need about 4.3 s, and 7 s is 1.6 times that (4.8 times the reference). A real file's tool needs far less (the
 * worst vendor sample file, 338 M units, about 0.35 s). The work budget is what bounds an honest job; this timeout is the
 * backstop for work the budget does not count, and a tool stopped by it loses its own result only. A request's tools
 * wait at most 7 s x (48 / 2) = 168 s for a worker (the measure deadline; those not started by then answer measure_busy),
 * so with the default queue the longest measurement request (168 + 7 = 175 s) is under the longest ask (180 s), so the
 * shutdown deadline and the connection timeout do not move. test/measure-pool.test.ts checks it against the budgets.
 */
export const MEASURE_TIMEOUT_MS = 7_000;

/**
 * The measure pool's caps, in jobs (one tool each), from the analysis settings: the queue holds MEASURE_QUEUE_PER x
 * ANALYZE_QUEUE jobs (48 by default: six 8-tool requests, nine of the page's 5-tool readouts) and a key may have
 * MEASURE_PER_KEY_PER x ANALYZE_PER_KEY jobs in flight (20: four page readouts, as the four requests a key had before
 * the unit was the tool). Two keys at their cap leave room for a third key's full request (2 x 19 waiting + 8 = 46 of 48).
 */
export const MEASURE_QUEUE_PER = 3;
export const MEASURE_PER_KEY_PER = 5;
/** The most tools one request holds (MEASURE_LIMITS.requestMeasurements): the floor of both caps, so it always fits. */
export const MEASURE_FULL_REQUEST = 8;

/**
 * The measurement work one key (or signed-in account) may spend, in the measurements' work units (src/measure/lsa.ts;
 * about a nanosecond each on the 2024 laptop they were measured on): 40,000 M a minute, two thirds of one measure
 * worker, with up to 120,000 M saved. What a key spends follows the work done, not the number of requests or tools: the
 * page's readout (5 tools) costs a median 948 M and at most 1,035 M on the slowest vendor sample file (example5; 60
 * cursor pairs with A over 5 to 55 % of the fiber and B over 60 to 95 %, the trace's events as neighbours; at most
 * 1,074 M with B at the end), and 3 to 23 M on the other files. A request is let in while the key has work left,
 * whatever it may cost, and each tool pays what it counted as it ends, so the cheapest readout is never refused for
 * what it might have cost. Completed readouts on that worst distribution: one every 1.5 s spends about what comes back
 * (measured over 5 minutes: the bucket stayed at 119 to 120 G; at 1,074 M each it would last 40 minutes), and one every
 * second drains about 10 G a minute (measured over 5 minutes: 120 G to 70 G, so about 12 minutes; at 1,074 M each,
 * 4.9). The page sends nothing while a cursor is dragged (one readout 150 ms after release) and cancels a readout still
 * on its way when it sends the next. One key flooding the heaviest requests (11,200 M each) gets its saved work and at
 * most 20 tools of overdraft once (152,000 M, about 2.5 minutes of one worker; each tool is charged as it ends, before
 * its slot frees), then 40,000 M a minute, two thirds of a worker. No request or tool count can do this: such a request
 * is one request of 8 tools, the same as an honest batch (docs/configuration.md). Not applied in the no-key modes or a
 * local process, where only the pool's own limits stand.
 */
export const MEASURE_WORK = Object.freeze({ perMinUnits: 40_000_000_000, burstUnits: 120_000_000_000 });

/** Exactly localhost, ::1 or a dotted 127.x.y.z address (no "127.evil.example"). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every((o) => Number(o) <= 255);
}

/**
 * "key" or "key:scope1+scope2". A suffix that is not all known scopes is part of the key. A key without a suffix gets the
 * default scopes (SCOPES), never `admin`; `admin` comes only from a suffix that names it (`key:read+locate+ask+admin`).
 */
export function parseKeyEntry(entry: string): { key: string; scopes: Scope[] } {
  const i = entry.lastIndexOf(':');
  if (i > 0) {
    const tail = entry.slice(i + 1).split('+').map((x) => x.trim().toLowerCase());
    if (tail.length && tail.every((x) => (ALL_SCOPES as readonly string[]).includes(x))) {
      return { key: entry.slice(0, i), scopes: [...new Set(tail)] as Scope[] };
    }
  }
  return { key: entry, scopes: [...SCOPES] };
}

export function hashKey(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest();
}

/** Stable, non-reversible identifier for a key (safe to log, used to scope stored traces). */
export function keyIdOf(key: string): string {
  return 'k' + createHash('sha256').update('backscatter-key-id:' + key, 'utf8').digest('hex').slice(0, 10);
}

export function readVersion(): string {
  const here = fileURLToPath(new URL('.', import.meta.url));
  for (const p of ['../package.json', '../../package.json']) {
    const f = resolve(here, p);
    try {
      if (existsSync(f)) {
        const v = JSON.parse(readFileSync(f, 'utf8')).version;
        if (typeof v === 'string') return v;
      }
    } catch {
      /* ignore */
    }
  }
  return '0.0.0';
}

/**
 * Validate the environment. `local: true` is for in-process entry points that serve no network API
 * (MCP over stdio, the CLI, the eval): auth settings are ignored there and forced to disabled.
 */
/** The second opinion's model when ANTHROPIC_REVIEW_MODEL is not set (docs/models.md: Opus 5.6 raised 0.20 false alarms per clean trace on 2026-12-22, bar 0.3; Sonnet 5.6 was not run, and Sonnet 5.5 raised 0.39). */
export const DEFAULT_REVIEW_MODEL = 'claude-opus-5-6';

export function loadConfig(env: Record<string, string | undefined> = process.env, opts: { local?: boolean } = {}): Config {
  const present: Record<string, string> = {};
  for (const k of Object.keys(EnvSchema.shape)) {
    const v = env[k];
    if (typeof v === 'string' && v.trim() !== '') present[k] = v;
  }
  const parsed = EnvSchema.safeParse(present);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  }
  const e = parsed.data;
  const issues: string[] = [];
  const prod = e.ENVIRONMENT === 'production';
  const environment: Environment = e.ENVIRONMENT ?? 'development';

  // ENVIRONMENT unset means development, which has no production refusals and no HSTS. On a loopback bind that is
  // right for a laptop. On any other address it is how a server ends up unprotected without anyone choosing it, so
  // it stops here: say production, or say development to mean it (that still logs a warning at startup).
  if (!opts.local && e.ENVIRONMENT === undefined && !isLoopbackHost(e.HOST)) {
    issues.push(`HOST=${e.HOST} is not a loopback address and ENVIRONMENT is not set. Set ENVIRONMENT=production on a server (the Docker image, Compose and the EKS manifests already do), or ENVIRONMENT=development to run without the production protections on purpose, or bind to 127.0.0.1`);
  }
  // The two test-only gate switches are refused in production in every auth mode, not only where the gate reads them.
  if (!opts.local && prod && e.AUTH_ALLOW_TEST_ENDPOINTS) issues.push('AUTH_ALLOW_TEST_ENDPOINTS=true is for test doubles and is refused in production');
  if (!opts.local && prod && e.AUTH_KEYS_URL) issues.push('AUTH_KEYS_URL is for test doubles and is refused in production');
  // The hosts the model client may reach besides the provider's own.
  const allowedHosts = aiAllowedHosts(e.AI_ALLOWED_HOSTS, issues, prod);

  // Auth
  // API keys: the plain variable is parsed in every network mode (duplicates are reported as before); the
  // file is read only where keys are used. Both go through parseKeyList, and the parsed list, not the raw
  // text, is what has to hold a key.
  let apiKeys: string[] = [];
  if (!opts.local && e.API_KEYS) apiKeys = parseKeyList(e.API_KEYS);
  if (opts.local) {
    e.AUTH_MODE = 'disabled';
  } else if (e.AUTH_MODE === 'disabled') {
    if (prod && !e.ALLOW_INSECURE) issues.push('AUTH_MODE=disabled is refused in production (set ALLOW_INSECURE=true only for an isolated test deployment; for Docker on your own machine use AUTH_MODE=local)');
    if (!isLoopbackHost(e.HOST) && !e.ALLOW_INSECURE) issues.push(`AUTH_MODE=disabled with HOST=${e.HOST} would expose an open API; bind to 127.0.0.1, or use AUTH_MODE=local in Docker`);
  } else if (e.AUTH_MODE === 'local') {
    // No key: requests must name localhost in Host, come from this machine (loopback or the container
    // runtime's private address) and not be cross-site. For Docker published on 127.0.0.1 only.
    if (e.TRUST_PROXY) issues.push('AUTH_MODE=local cannot be used with TRUST_PROXY (in any form: true, a hop count or a list of ranges): a reverse proxy in front means this is not a local service; use AUTH_MODE=proxy or apikey');
    for (const o of e.CORS_ORIGINS) {
      try {
        if (!isLoopbackHost(new URL(o).hostname.replace(/^\[|\]$/g, ''))) issues.push(`AUTH_MODE=local allows only localhost CORS_ORIGINS, not "${o}"`);
      } catch {
        /* reported below */
      }
    }
  } else if (e.AUTH_MODE === 'lan') {
    // No key on a home network: the peer must be a private address, Host must be one of LAN_HOSTS (or
    // localhost), and cross-site writes are refused. The names stop DNS rebinding the way localhost does in
    // local mode. For a server on the LAN, never behind a proxy or published to the internet.
    if (!e.LAN_HOSTS.length) issues.push('AUTH_MODE=lan needs LAN_HOSTS: the addresses people open, e.g. LAN_HOSTS=10.0.0.43,backscatter.lan');
    for (const h of e.LAN_HOSTS) {
      const ok = h.length <= 253 && h.split('.').every((l) => /^[a-z0-9-]{1,63}$/i.test(l) && !l.startsWith('-') && !l.endsWith('-'));
      if (!ok) issues.push(`LAN_HOSTS entry "${h}" must be a host name or IPv4 address (no scheme, port, path or wildcard)`);
    }
    if (e.TRUST_PROXY) issues.push('AUTH_MODE=lan cannot be used with TRUST_PROXY (in any form: true, a hop count or a list of ranges): a reverse proxy in front hides who is asking; use AUTH_MODE=proxy or apikey');
    const lanHosts = new Set(e.LAN_HOSTS.map((h) => h.toLowerCase()));
    for (const o of e.CORS_ORIGINS) {
      try {
        const hn = new URL(o).hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (!isLoopbackHost(hn) && !lanHosts.has(hn)) issues.push(`AUTH_MODE=lan allows only CORS_ORIGINS on localhost or LAN_HOSTS, not "${o}"`);
      } catch {
        /* reported below */
      }
    }
  } else if (e.AUTH_MODE === 'apikey' || e.AUTH_MODE === 'proxy') {
    // The variable wins when both are set (the file is not opened). A source that is set but parses to no
    // keys (only commas, blank lines or # comment lines) fails startup in both modes: it names the setting,
    // never the content. With no source at all, apikey mode fails too; proxy mode may run without keys.
    let source: 'API_KEYS' | 'API_KEYS_FILE' | null = null;
    if (e.API_KEYS) source = 'API_KEYS';
    else if (e.API_KEYS_FILE) {
      const text = secretFromFile('API_KEYS_FILE', e.API_KEYS_FILE, issues);
      if (text !== null) {
        source = 'API_KEYS_FILE';
        apiKeys = parseKeyList(text);
      }
    }
    if (source && apiKeys.length === 0) {
      issues.push(`${source} holds no keys (only separators, blank lines or # comment lines); put at least one key in it, e.g. from \`openssl rand -hex 24\``);
    } else if (e.AUTH_MODE === 'apikey' && !source && !e.API_KEYS_FILE) {
      issues.push('AUTH_MODE=apikey needs at least one key in API_KEYS (comma separated, or API_KEYS_FILE, a file holding them), e.g. from `openssl rand -hex 24`');
    }
  }
  if (e.AUTH_MODE === 'apikey' || e.AUTH_MODE === 'proxy') {
    for (const [i, k] of apiKeys.map((x) => parseKeyEntry(x).key).entries()) {
      if (k.startsWith('#')) issues.push(`API_KEYS entry ${i + 1} starts with #; a comment goes on a line of its own, and a key cannot start with #`);
      if (k.length < 16) issues.push(`API_KEYS entry ${i + 1} is shorter than 16 characters`);
      if (/\s/.test(k)) issues.push(`API_KEYS entry ${i + 1} contains whitespace`);
      if (k.startsWith('eyJ')) issues.push(`API_KEYS entry ${i + 1} looks like a JWT; use a random key (openssl rand -hex 24)`);
    }
  }
  // The role settings are read only behind a gate. Anywhere else they change nothing (a .env shared with a gated setup, say),
  // so they are not refused: they are named in a startup warning that says they are ignored in this mode.
  const ignoredRoleSettings: string[] = [];
  if (!opts.local && e.AUTH_MODE !== 'proxy') {
    for (const [name, set] of [['AUTH_ADMINS', e.AUTH_ADMINS.length > 0], ['AUTH_ADMIN_ROLE', !!e.AUTH_ADMIN_ROLE], ['AUTH_DEFAULT_ROLE', !!e.AUTH_DEFAULT_ROLE]] as const) {
      if (set) ignoredRoleSettings.push(name);
    }
  }
  const gate = e.AUTH_MODE === 'proxy' && !opts.local ? gateSettings(e, prod, issues) : null;

  // AI
  // No other switch (ALLOW_INSECURE included) unlocks this one: in production the model client reaches the provider's
  // own host, or a host named in AI_ALLOWED_HOSTS over https, and nothing else.
  if (e.AGENT_ALLOW_NON_AWS && prod) {
    // Say what to do about the address actually in use: plain http is never allowed in production, so naming its host
    // in AI_ALLOWED_HOSTS would not help; an https gateway is what that list is for.
    const inUse = e.AI_PROVIDER === 'anthropic' && e.ANTHROPIC_BASE_URL ? e.ANTHROPIC_BASE_URL : e.BEDROCK_MANTLE_BASE_URL;
    const plain = /^http:/i.test(inUse);
    issues.push(`AGENT_ALLOW_NON_AWS=true is for local test doubles and is always refused in production. ${plain ? 'The model address is plain http, which production never allows: use the provider\'s own https address, or run the test double with ENVIRONMENT=development' : 'Remove it; to reach an https gateway, name its host in AI_ALLOWED_HOSTS'}`);
  }
  if (!e.AGENT_ALLOW_NON_AWS && !BEDROCK_MANTLE_URL_RE.test(e.BEDROCK_MANTLE_BASE_URL) && !allowlistedHttps(e.BEDROCK_MANTLE_BASE_URL, allowedHosts)) {
    issues.push(prod && /^http:/i.test(e.BEDROCK_MANTLE_BASE_URL) ? 'BEDROCK_MANTLE_BASE_URL must be https://bedrock-mantle.<region>.api.aws/v1: plain http is never allowed in production (a test double needs ENVIRONMENT=development and AGENT_ALLOW_NON_AWS=true)' : 'BEDROCK_MANTLE_BASE_URL must be https://bedrock-mantle.<region>.api.aws/v1, or an https address on a host named in AI_ALLOWED_HOSTS (AGENT_ALLOW_NON_AWS=true is for a local test double outside production)');
  }
  if (e.AGENT_ALLOW_NON_AWS) {
    try {
      const u = new URL(e.BEDROCK_MANTLE_BASE_URL);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') issues.push('BEDROCK_MANTLE_BASE_URL must be http(s)');
      if (u.username || u.password) issues.push('BEDROCK_MANTLE_BASE_URL must not embed credentials');
    } catch {
      issues.push('BEDROCK_MANTLE_BASE_URL is not a URL');
    }
  }
  if (e.AI_PROVIDER === 'bedrock_mantle') {
    if (!e.BEDROCK_API_KEY && e.BEDROCK_API_KEY_FILE) e.BEDROCK_API_KEY = secretFromFile('BEDROCK_API_KEY_FILE', e.BEDROCK_API_KEY_FILE, issues);
    if (!e.BEDROCK_API_KEY && !e.BEDROCK_API_KEY_FILE) issues.push('AI_PROVIDER=bedrock_mantle needs BEDROCK_API_KEY (or BEDROCK_API_KEY_FILE, a file holding the key)');
  }
  if (!/^[A-Za-z0-9._:\-/]{1,128}$/.test(e.BEDROCK_MODEL)) issues.push('BEDROCK_MODEL has unexpected characters');
  const anthropic = anthropicSettings(e, issues, prod, allowedHosts);
  const reviewModel = e.ANTHROPIC_REVIEW_MODEL || DEFAULT_REVIEW_MODEL;
  if (!/^[A-Za-z0-9._:\-/]{1,128}$/.test(reviewModel)) issues.push('ANTHROPIC_REVIEW_MODEL has unexpected characters');

  // CORS: exact origins only
  const cors: string[] = [];
  for (const o of e.CORS_ORIGINS) {
    if (o.includes('*')) {
      issues.push(`CORS_ORIGINS entry "${o}" is a wildcard; list exact origins`);
      continue;
    }
    try {
      const u = new URL(o);
      if (u.origin !== o.replace(/\/$/, '') || (u.protocol !== 'https:' && u.protocol !== 'http:')) {
        issues.push(`CORS_ORIGINS entry "${o}" must be an exact origin like https://ops.example.net (no path)`);
        continue;
      }
      if (prod && u.protocol !== 'https:' && !isLoopbackHost(u.hostname)) issues.push(`CORS_ORIGINS entry "${o}" must use https in production`);
      cors.push(u.origin);
    } catch {
      issues.push(`CORS_ORIGINS entry "${o}" is not a URL`);
    }
  }

  // The public origin (security.txt Canonical): https, origin only; plain http only on a loopback host.
  let publicUrl: string | null = null;
  if (e.PUBLIC_URL) {
    try {
      const u = new URL(e.PUBLIC_URL);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) issues.push(`PUBLIC_URL "${e.PUBLIC_URL}" must use https`);
      else if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) issues.push(`PUBLIC_URL "${e.PUBLIC_URL}" must be an origin like https://backscatter.example.com (no path, query or user)`);
      else publicUrl = u.origin;
    } catch {
      issues.push(`PUBLIC_URL "${e.PUBLIC_URL}" is not a URL`);
    }
  }

  // Who offers this copy, and the contact address: plain text for the terms, the Legal dialog and security.txt.
  const legalName = e.LEGAL_NAME ?? DEFAULT_LEGAL_NAME;
  if (!LEGAL_NAME_RE.test(legalName)) issues.push('LEGAL_NAME must be 1 to 80 letters, digits, spaces and . , & \' ( ) - (the name of the person or company offering this copy)');
  const contact = e.CONTACT_EMAIL ?? DEFAULT_CONTACT_EMAIL;
  if (!CONTACT_EMAIL_RE.test(contact)) issues.push(`CONTACT_EMAIL "${contact.slice(0, 80)}" must be one email address like security@example.com`);

  // Paths
  const absOrNull = (p: string | null) => (p ? (isAbsolute(p) ? p : resolve(process.cwd(), p)) : null);
  const persistDir = absOrNull(e.PERSIST_DIR);
  // Like every other setting, a database-only one with a value it can never take is refused, database or not; a valid one
  // without a database is only named in a startup warning (ignoredStoreSettings).
  if (e.ORG_SLUG && !ORG_SLUG_RE.test(e.ORG_SLUG)) issues.push('ORG_SLUG must be 1 to 40 lower-case letters, digits, - and _, starting with a letter or digit');
  const database = databaseSettings(e, issues, prod, !!persistDir, { local: !!opts.local, present });
  // The HTTP service keeps its traces in the database when one is configured; the local entry points never do.
  const dbStore = !!database && !opts.local;
  const ignoredStoreSettings = dbStore ? MEMORY_ONLY_SETTINGS.filter((k) => k in present) : database || opts.local ? [] : DATABASE_ONLY_SETTINGS.filter((k) => k in present);
  const mcpFileRoot = absOrNull(e.MCP_FILE_ROOT);
  if (mcpFileRoot && (mcpFileRoot === '/' || mcpFileRoot === resolve('/'))) issues.push('MCP_FILE_ROOT must not be the filesystem root');

  if (e.RATE_LIMIT_BURST < MIN_RATE_BURST) {
    issues.push(`RATE_LIMIT_BURST must be at least ${MIN_RATE_BURST} (the cost of the most expensive request, the AI second opinion); a smaller burst would refuse it with 429 forever`);
  }

  const keys = apiKeys.map(parseKeyEntry);
  const withKeys = e.AUTH_MODE === 'apikey' || e.AUTH_MODE === 'proxy';
  if (new Set(keys.map((k) => k.key)).size !== keys.length) issues.push('API_KEYS has a duplicate key');
  const auditLog = absOrNull(e.AUDIT_LOG);


  // A socket with nothing on it while the server waits must outlive the longest thing the server can do on
  // one request: a multipart ask waits in the analysis queue, is analyzed, then runs the agent to its deadline.
  const analysisMs = e.ANALYZE_TIMEOUT_MS * (Math.ceil(e.ANALYZE_QUEUE / e.ANALYZE_WORKERS) + 1);
  const aiCallMs = Math.max(e.AGENT_DEADLINE_MS, e.REVIEW_DEADLINE_MS) + analysisMs;
  // A measurement's tools wait in the measure queue (MEASURE_QUEUE_PER x the analysis queue, in tools, on as many workers)
  // and each runs to its timeout at most.
  // Floors: a full request (MEASURE_LIMITS.requestMeasurements, 8 tools) always fits an idle pool, in every mode: all 8
  // may wait (the queue holds at least 8) and one key may hold all 8 (at least 8 in flight).
  const measureQueue = Math.max(MEASURE_QUEUE_PER * e.ANALYZE_QUEUE, MEASURE_FULL_REQUEST);
  const measurePerKey = Math.max(MEASURE_PER_KEY_PER * e.ANALYZE_PER_KEY, MEASURE_FULL_REQUEST);
  // A request's tools wait at most measureDeadlineMs for a worker (the ones that have not started by then answer
  // measure_busy), and a tool that started runs MEASURE_TIMEOUT_MS at most, so no measurement request lasts longer than
  // measureCallMs, however many owners take turns between its tools.
  const measureDeadlineMs = MEASURE_TIMEOUT_MS * Math.ceil(measureQueue / e.ANALYZE_WORKERS);
  const measureCallMs = measureDeadlineMs + MEASURE_TIMEOUT_MS;
  const longestCallMs = Math.max(aiCallMs, measureCallMs);
  // The no-key modes have no per-person identity: every request is the owner `anon` (src/principal.ts). A local process
  // (the CLI, the stdio MCP server: one person, the owner `local`) has nobody to be fair between either.
  const sharedOwner = !!opts.local || e.AUTH_MODE === 'local' || e.AUTH_MODE === 'lan' || e.AUTH_MODE === 'disabled';
  if (e.CONNECTION_TIMEOUT_MS !== 0 && e.CONNECTION_TIMEOUT_MS < longestCallMs + 5000) {
    const measureNote = measureCallMs > aiCallMs ? `; a measurement can wait and run longer, ${measureCallMs} ms (MEASURE_TIMEOUT_MS ${MEASURE_TIMEOUT_MS} a tool, in code, x the measure queue)` : '';
    issues.push(`CONNECTION_TIMEOUT_MS=${e.CONNECTION_TIMEOUT_MS} would close the connection of a running ask or review (the longest AI deadline plus the analysis queue and time is ${aiCallMs} ms: AGENT_DEADLINE_MS=${e.AGENT_DEADLINE_MS}, REVIEW_DEADLINE_MS=${e.REVIEW_DEADLINE_MS}, ANALYZE_TIMEOUT_MS=${e.ANALYZE_TIMEOUT_MS}, ANALYZE_QUEUE=${e.ANALYZE_QUEUE}, ANALYZE_WORKERS=${e.ANALYZE_WORKERS}${measureNote}); set it above ${longestCallMs + 5000} or leave it unset`);
  }
  const connectionTimeoutMs = e.CONNECTION_TIMEOUT_MS || Math.max(120000, longestCallMs + 30000);

  if (e.AUDIT_REQUIRED && !auditLog) issues.push('AUDIT_REQUIRED=true needs AUDIT_LOG: set AUDIT_LOG to a file path (the audit file is what can fail), or unset AUDIT_REQUIRED');
  if (e.SHUTDOWN_DEADLINE_MS !== 0 && e.SHUTDOWN_DEADLINE_MS < 1000) issues.push('SHUTDOWN_DEADLINE_MS must be 0 (the default: the longest request plus 20 s) or 1000 to 600000');
  if (issues.length) throw new ConfigError(issues);

  return {
    version: readVersion(),
    port: e.PORT,
    host: e.HOST,
    environment,
    allowInsecure: e.ALLOW_INSECURE,
    testEndpoints: !!gate && !!e.AUTH_KEYS_URL && !prod,
    trustProxy: e.TRUST_PROXY,
    logLevel: e.LOG_LEVEL,
    auth: {
      mode: e.AUTH_MODE,
      gate,
      keyHashes: withKeys ? keys.map((k) => hashKey(k.key)) : [],
      keyIds: withKeys ? keys.map((k) => keyIdOf(k.key)) : [],
      keyScopes: withKeys ? keys.map((k) => k.scopes) : [],
      lanHosts: e.AUTH_MODE === 'lan' ? [...new Set(e.LAN_HOSTS.map((h) => h.toLowerCase()))] : [],
      ignoredRoleSettings,
    },
    defaultUnits: e.DEFAULT_UNITS,
    maxUploadMb: e.MAX_UPLOAD_MB,
    maxUploadBytes: e.MAX_UPLOAD_MB * 1024 * 1024,
    http: { requestTimeoutMs: e.REQUEST_TIMEOUT_MS, connectionTimeoutMs },
    // With a database, a trace is kept TRACE_RETENTION_DAYS and one person keeps at most TRACE_QUOTA_PER_PERSON; the memory
    // store's TRACE_TTL_MIN and TRACE_MAX_PER_KEY are refused there (databaseSettings).
    traceTtlMs: dbStore ? database!.retentionDays * 86_400_000 : e.TRACE_TTL_MIN * 60_000,
    traceMax: e.TRACE_MAX,
    traceMaxBytes: e.TRACE_MAX_MB * 1024 * 1024,
    traceMaxPerKey: dbStore ? database!.quotaPerPerson : e.TRACE_MAX_PER_KEY,
    persistDir,
    database,
    traceStore: dbStore ? 'database' : persistDir ? 'disk' : 'memory',
    ignoredStoreSettings,
    publicUrl,
    legal: { name: legalName, contact },
    analyze: { workers: e.ANALYZE_WORKERS, timeoutMs: e.ANALYZE_TIMEOUT_MS, queue: e.ANALYZE_QUEUE, perKey: e.ANALYZE_PER_KEY, runningPerKey: sharedOwner ? e.ANALYZE_WORKERS : Math.max(1, e.ANALYZE_WORKERS - 1) },
    measure: sharedOwner
      ? { workers: e.ANALYZE_WORKERS, timeoutMs: MEASURE_TIMEOUT_MS, deadlineMs: measureDeadlineMs, queue: measureQueue, perKey: null, runningPerKey: e.ANALYZE_WORKERS, fairBy: 'request', work: null }
      : { workers: e.ANALYZE_WORKERS, timeoutMs: MEASURE_TIMEOUT_MS, deadlineMs: measureDeadlineMs, queue: measureQueue, perKey: measurePerKey, runningPerKey: Math.max(1, e.ANALYZE_WORKERS - 1), fairBy: 'owner', work: { ...MEASURE_WORK } },
    ask: { deadlineMs: e.AGENT_DEADLINE_MS, maxConcurrent: e.ASK_MAX_CONCURRENT, maxPerKey: e.ASK_MAX_PER_KEY },
    bodies: { totalBytes: e.BODY_IN_FLIGHT * e.MAX_UPLOAD_MB * 1024 * 1024, perKeyBytes: Math.min(e.BODY_IN_FLIGHT_PER_KEY, e.BODY_IN_FLIGHT) * e.MAX_UPLOAD_MB * 1024 * 1024, stallMs: e.BODY_STALL_MS, minBytesPerS: e.BODY_MIN_KB_PER_S * 1024 },
    auditLog,
    shutdownDeadlineMs: e.SHUTDOWN_DEADLINE_MS || Math.min(600000, longestCallMs + 20000),
    longestRequestMs: longestCallMs,
    auditRequired: e.AUDIT_REQUIRED,
    ai: {
      provider: e.AI_PROVIDER,
      ...(e.AI_PROVIDER === 'anthropic'
        ? anthropic
        : { baseUrl: e.BEDROCK_MANTLE_BASE_URL.replace(/\/$/, ''), apiKey: e.BEDROCK_API_KEY, model: e.BEDROCK_MODEL }),
      api: e.AGENT_API,
      maxSteps: e.AGENT_MAX_STEPS,
      timeoutMs: e.AGENT_TIMEOUT_MS,
      retries: e.AGENT_RETRIES,
      allowNonAws: e.AGENT_ALLOW_NON_AWS,
      allowedHosts,
      pinHost: prod,
      reasoningEffort: e.AGENT_REASONING_EFFORT,
      maxOutputTokens: e.AGENT_MAX_OUTPUT_TOKENS,
      review: { enabled: e.REVIEW_ENABLED, model: reviewModel, deadlineMs: e.REVIEW_DEADLINE_MS, effort: e.REVIEW_EFFORT },
    },
    mcpFileRoot,
    corsOrigins: cors,
    rateLimit: { perMin: e.RATE_LIMIT_PER_MIN, burst: e.RATE_LIMIT_BURST },
  };
}

/**
 * Split an API key list, from API_KEYS or API_KEYS_FILE (one rule for both): entries are comma separated
 * and/or one per line; LF, CRLF and CR all end a line; a line whose first non-space character is `#` is a
 * comment; blank lines and empty entries between commas are skipped; each entry is trimmed.
 */
function parseKeyList(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .flatMap((line) => line.split(','))
    .map((x) => x.trim())
    .filter(Boolean);
}

/**
 * Read a secret from the file named by an `*_FILE` setting (a mounted secret, e.g. API_KEYS_FILE).
 * The text is trimmed, so a trailing newline is harmless. An unreadable or empty file records an issue and
 * returns null; the issue names the setting, never the path or the contents. Callers read a file only when
 * the plain variable is empty (the variable wins when both are set).
 */
function secretFromFile(setting: string, file: string, issues: string[]): string | null {
  try {
    const text = readFileSync(file, 'utf8').trim();
    if (text) return text;
    issues.push(`${setting} is empty`);
  } catch {
    issues.push(`${setting} cannot be read`);
  }
  return null;
}

/**
 * DATABASE_URL, or the file DATABASE_URL_FILE names (a mounted secret; the variable wins when both are set), and the DB_*
 * settings. Null when neither is set: nothing else about a database is read then, and nothing changes. Every issue names
 * the setting and never repeats the value, the path or the file's contents.
 */
function databaseSettings(e: z.infer<typeof EnvSchema>, issues: string[], prod: boolean, persist: boolean, at: { local: boolean; present: Record<string, string> }): DatabaseSettings | null {
  let url = e.DATABASE_URL;
  if (!url && e.DATABASE_URL_FILE) url = secretFromFile('DATABASE_URL_FILE', e.DATABASE_URL_FILE, issues);
  if (!url) return null;
  const name = e.DATABASE_URL ? 'DATABASE_URL' : 'DATABASE_URL_FILE';
  let ok = true;
  let local = false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
      issues.push(`${name} must be a postgres:// or postgresql:// URL`);
      ok = false;
    } else if (!u.hostname) {
      issues.push(`${name} must name a host`);
      ok = false;
    } else if (u.search || u.hash || /[?#]/.test(url)) {
      // None at all, not a list of safe ones: the pg driver lays every parameter it parses from the URL over the settings
      // the service gives it (statement_timeout=0, options=-c ..., host=/elsewhere, sslmode ...), so a parameter could
      // quietly undo DB_STATEMENT_TIMEOUT_MS or DB_SSL. Each setting the driver uses has its own DB_* setting.
      issues.push(`${name} must not carry query parameters or a fragment (?statement_timeout=, ?options=, ?sslmode= ...): use the DB_* settings instead`);
      ok = false;
    } else {
      let host = u.hostname;
      try {
        host = decodeURIComponent(host);
      } catch {
        /* not percent-encoded: as it is */
      }
      // A unix socket (a host that is a path) or a loopback address: the connection does not leave this machine.
      local = host.startsWith('/') || isLoopbackHost(host.replace(/^\[|\]$/g, ''));
    }
  } catch {
    issues.push(`${name} is not a URL`);
    ok = false;
  }
  if (persist) {
    issues.push(`${name} and PERSIST_DIR cannot be used together: with a database the traces are kept there. Unset PERSIST_DIR`);
    ok = false;
  }
  let sslCa: string | null = null;
  if (e.DB_SSL_CA_FILE) {
    try {
      sslCa = readFileSync(e.DB_SSL_CA_FILE, 'utf8');
      if (!/-----BEGIN CERTIFICATE-----/.test(sslCa)) {
        issues.push('DB_SSL_CA_FILE must hold PEM certificates');
        ok = false;
      }
    } catch {
      issues.push('DB_SSL_CA_FILE cannot be read');
      ok = false;
    }
  }
  // The trace store settings. The local entry points keep no traces in the database, so only the connection matters there.
  // ORG_SLUG itself is checked in loadConfig, with or without a database.
  const orgSlug = e.ORG_SLUG ?? 'default';
  let blobDir: string | null = null;
  if (!at.local) {
    if (!e.BLOB_DIR) {
      issues.push(`${name} needs BLOB_DIR: the folder the trace files are kept in (the database holds the rows, not the files). Use a persistent volume`);
      ok = false;
    } else blobDir = isAbsolute(e.BLOB_DIR) ? resolve(e.BLOB_DIR) : resolve(process.cwd(), e.BLOB_DIR);
    // The memory store's limits would read as the database's and do not apply to it: refused, so nobody keeps traces a
    // year while believing TRACE_TTL_MIN, or expects the oldest trace to be dropped at TRACE_MAX_PER_KEY.
    if ('TRACE_TTL_MIN' in at.present) {
      issues.push(`TRACE_TTL_MIN does not apply with ${name}: traces are kept TRACE_RETENTION_DAYS (default 365) after their last upload. Unset TRACE_TTL_MIN`);
      ok = false;
    }
    if ('TRACE_MAX_PER_KEY' in at.present) {
      issues.push(`TRACE_MAX_PER_KEY does not apply with ${name}: one person or key keeps at most TRACE_QUOTA_PER_PERSON traces (default 2000), and an upload past it is refused, nothing is dropped. Unset TRACE_MAX_PER_KEY`);
      ok = false;
    }
  }
  // A byte limit below the largest upload would refuse a file the size limit lets through, whoever sends it.
  if (!at.local && e.TRACE_BYTES_PER_PERSON !== 0 && e.TRACE_BYTES_PER_PERSON < e.MAX_UPLOAD_MB * 1024 * 1024) {
    issues.push(`TRACE_BYTES_PER_PERSON must be 0 (no byte limit) or at least MAX_UPLOAD_MB (${e.MAX_UPLOAD_MB} MB, ${e.MAX_UPLOAD_MB * 1024 * 1024} bytes): below it, a file the size limit accepts could never be kept`);
    ok = false;
  }
  if (!ok) return null;
  // TLS follows where the database is, not ENVIRONMENT: verify-full for any host off this machine, off for loopback or a
  // socket. Anything weaker to a remote host is refused in production unless DB_ALLOW_INSECURE_TLS=true says it is meant
  // (a private network a person has decided on); it is a PROTECTION OFF line at startup either way (src/http/startup.ts).
  const ssl = e.DB_SSL ?? (local ? 'off' : 'verify-full');
  if (prod && !local && ssl !== 'verify-full' && !e.DB_ALLOW_INSECURE_TLS) {
    issues.push(`DB_SSL=${ssl} is refused in production for a database off this machine: ${ssl === 'off' ? 'the connection would not be encrypted' : 'the server\'s certificate would not be checked'}. Use DB_SSL=verify-full (with DB_SSL_CA_FILE for RDS), or set DB_ALLOW_INSECURE_TLS=true to mean it`);
    return null;
  }
  const secret = url;
  return {
    connectionString: () => secret,
    poolMax: e.DB_POOL_MAX,
    connectTimeoutMs: e.DB_CONNECT_TIMEOUT_MS,
    statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
    ssl,
    sslCa,
    local,
    orgSlug,
    migrate: e.DB_MIGRATE ?? 'check',
    blobDir,
    retentionDays: e.TRACE_RETENTION_DAYS,
    quotaPerPerson: e.TRACE_QUOTA_PER_PERSON,
    bytesPerPerson: e.TRACE_BYTES_PER_PERSON,
    peopleMax: e.PEOPLE_MAX,
    statsPerPerson: e.STATS_PER_PERSON,
    statsRawDays: e.STATS_RAW_DAYS,
    statsDailyDays: e.STATS_DAILY_DAYS,
  };
}

/** An organization's name (ORG_SLUG): the orgs.slug check in migrations/0001_init.sql. */
const ORG_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** LEGAL_NAME when unset: the maker's handle, so the terms name no person unless the operator sets one. */
export const DEFAULT_LEGAL_NAME = 'CamoZeroDay';
/** CONTACT_EMAIL when unset: the maker's security mailbox (SECURITY.md). */
export const DEFAULT_CONTACT_EMAIL = 'security@osisekfamily.com';
// Letters (any script), digits, spaces and a few marks: no < > " ; or line break can reach the page or security.txt.
const LEGAL_NAME_RE = /^(?=.*\S)[\p{L}\p{N} .,&'()-]{1,80}$/u;
// One plain address: no spaces, quotes, angle brackets, commas or line breaks; a dot in the domain.
const CONTACT_EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** Settings read only with a database; without one they change nothing (named in a startup warning). */
const DATABASE_ONLY_SETTINGS = ['ORG_SLUG', 'DB_MIGRATE', 'BLOB_DIR', 'TRACE_RETENTION_DAYS', 'TRACE_QUOTA_PER_PERSON', 'TRACE_BYTES_PER_PERSON', 'PEOPLE_MAX', 'STATS_PER_PERSON', 'STATS_RAW_DAYS', 'STATS_DAILY_DAYS'];
/** The memory store's cap on entries: with a database there is no such store (the analysis cache is held to TRACE_MAX_MB). */
const MEMORY_ONLY_SETTINGS = ['TRACE_MAX'];

/** s without the slashes at its end. */
function withoutTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

/**
 * s cut at the first "/" that has no line break (\n, \r, U+2028, U+2029) after it, which is what
 * s.replace(/\/.*$/, '') does ("." does not match a line break and "$" is the end of the text).
 */
function fromFirstSlashOnLine(s: string): string {
  let lastBreak = -1;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s[i];
    if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') {
      lastBreak = i;
      break;
    }
  }
  const at = s.indexOf('/', lastBreak + 1);
  return at < 0 ? s : s.slice(0, at);
}

/**
 * AI_PROVIDER=anthropic: the Anthropic Messages API. The key comes from ANTHROPIC_API_KEY, or from the
 * file named by ANTHROPIC_API_KEY_FILE (a mounted secret); either can be
 * filled from AWS Secrets Manager or another secrets manager by the platform, no code change. The base
 * URL must be https; plain http is accepted only on a loopback address with AGENT_ALLOW_NON_AWS=true
 * (local test doubles, refused in production).
 */
function anthropicSettings(e: z.infer<typeof EnvSchema>, issues: string[], prod: boolean, allowedHosts: string[]): { baseUrl: string; apiKey: string | null; model: string } {
  const selected = e.AI_PROVIDER === 'anthropic';
  let key = e.ANTHROPIC_API_KEY;
  if (!key && e.ANTHROPIC_API_KEY_FILE && selected) key = secretFromFile('ANTHROPIC_API_KEY_FILE', e.ANTHROPIC_API_KEY_FILE, issues);
  if (selected && !key && !e.ANTHROPIC_API_KEY_FILE) issues.push('AI_PROVIDER=anthropic needs ANTHROPIC_API_KEY (or ANTHROPIC_API_KEY_FILE, a file holding the key)');
  if (selected && key && /\s/.test(key)) issues.push('ANTHROPIC_API_KEY contains whitespace');
  let baseUrl = DEFAULT_ANTHROPIC_BASE_URL;
  if (e.ANTHROPIC_BASE_URL) {
    try {
      const u = new URL(e.ANTHROPIC_BASE_URL);
      const loopback = isLoopbackHost(u.hostname.replace(/^\[|\]$/g, ''));
      if (u.username || u.password) issues.push('ANTHROPIC_BASE_URL must not embed credentials');
      else if (u.protocol === 'https:' && prod && selected && u.host !== ANTHROPIC_HOST && !allowedHosts.includes(u.host)) {
        issues.push(`ANTHROPIC_BASE_URL host ${u.host} is not ${ANTHROPIC_HOST} and is not named in AI_ALLOWED_HOSTS; production sends the API key and file text only to ${ANTHROPIC_HOST} unless you name another host there`);
      } else if (u.protocol === 'https:' || (u.protocol === 'http:' && loopback && e.AGENT_ALLOW_NON_AWS)) baseUrl = withoutTrailingSlashes(e.ANTHROPIC_BASE_URL);
      else issues.push('ANTHROPIC_BASE_URL must be https (plain http only on a loopback address with AGENT_ALLOW_NON_AWS=true, for a local test double)');
    } catch {
      issues.push('ANTHROPIC_BASE_URL is not a URL');
    }
  }
  if (!/^[A-Za-z0-9._:\-/]{1,128}$/.test(e.ANTHROPIC_MODEL)) issues.push('ANTHROPIC_MODEL has unexpected characters');
  return { baseUrl, apiKey: selected ? key : null, model: e.ANTHROPIC_MODEL };
}

/**
 * AI_ALLOWED_HOSTS: host names (or host:port) the model client may reach in addition to the provider's own, always
 * over https. Entries are lower-cased and a default :443 is dropped, so they compare equal to URL.host.
 * No scheme, path, user or wildcard.
 */
function aiAllowedHosts(list: string[], issues: string[], prod: boolean): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const h = raw.toLowerCase();
    let host: string | null = null;
    if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(h)) {
      try {
        host = new URL(`https://${h}`).host;
      } catch {
        host = null;
      }
    }
    if (host === null) issues.push(`AI_ALLOWED_HOSTS entry "${raw}" must be a host name or host:port (no scheme, path, user or wildcard)`);
    else if (prod && isLocalLiteral(new URL(`https://${host}`).hostname)) issues.push(`AI_ALLOWED_HOSTS entry "${raw}" is a loopback, link-local or unspecified address (${host}); production never sends the API key and file text to this machine or to a metadata address. Use a host name`);
    else if (!out.includes(host)) out.push(host);
  }
  return out;
}

/**
 * A host (as URL.hostname gives it: decimal, octal and hex forms already turned into dotted, IPv6 in brackets) that
 * is this machine or a link-local address, such as the cloud metadata address 169.254.169.254.
 */
function isLocalLiteral(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const v = isIP(h);
  if (v === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 127 || (a === 169 && b === 254);
  }
  if (v === 6) {
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      return isLocalLiteral(`${hi >> 8}.${hi & 255}.0.0`);
    }
    return h === '::' || h === '::1' || /^fe[89ab][0-9a-f]:/.test(h);
  }
  return false;
}

/** True when url is https, has no credentials and sits on one of the allowed hosts. */
function allowlistedHttps(url: string, allowedHosts: string[]): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && allowedHosts.includes(u.host);
  } catch {
    return false;
  }
}

/**
 * May the model client talk to ai.baseUrl? The same rule loadConfig applies at startup, checked again where the
 * client is built, so a Config assembled another way cannot reach a host the settings would have refused.
 * AGENT_ALLOW_NON_AWS (never set in production) is the test-double switch; otherwise https to the provider's own
 * host (Bedrock Mantle's address, or api.anthropic.com), to a host in AI_ALLOWED_HOSTS, or, outside production,
 * to any https host for the Anthropic provider.
 */
export function aiEndpointAllowed(ai: Pick<Config['ai'], 'provider' | 'baseUrl' | 'allowNonAws' | 'allowedHosts' | 'pinHost'>): boolean {
  if (ai.allowNonAws) return true;
  let u: URL;
  try {
    u = new URL(ai.baseUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  if (ai.allowedHosts.includes(u.host)) return true;
  if (ai.provider === 'anthropic') return u.host === ANTHROPIC_HOST || !ai.pinHost;
  return BEDROCK_MANTLE_URL_RE.test(ai.baseUrl);
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALB_ARN_RE = /^arn:(aws|aws-us-gov|aws-cn):elasticloadbalancing:([a-z]{2}(?:-gov)?-[a-z]+-\d):(\d{12}):loadbalancer\/app\/[A-Za-z0-9-]{1,32}\/[0-9a-f]{16}$/;
const HEADER_NAME_RE = /^[a-z0-9-]{1,64}$/;
/** Headers a gate token may never be read from: unsigned identity headers any client could send. */
const UNSIGNED_IDENTITY_HEADERS = ['x-forwarded-email', 'x-forwarded-user', 'x-forwarded-preferred-username', 'x-auth-request-email', 'x-auth-request-user', 'x-goog-authenticated-user-email', 'x-goog-authenticated-user-id', 'x-amzn-oidc-identity', 'x-amzn-oidc-accesstoken', 'x-ms-client-principal', 'x-ms-client-principal-name', 'x-ms-client-principal-id', 'x-ms-token-aad-access-token', 'x-ms-token-google-access-token', 'x-forwarded-access-token', 'cookie', 'x-api-key'];

/** local@domain.tld with no spaces, '|' or second '@', checked without a backtracking regex (S8786). */
function isPlainEmail(v: string): boolean {
  const at = v.indexOf('@');
  if (at <= 0 || at !== v.lastIndexOf('@') || /[\s|]/.test(v)) return false;
  const labels = v.slice(at + 1).split('.');
  return labels.length >= 2 && labels.every((l) => /^[a-z0-9-]{1,63}$/.test(l)) && /^[a-z]{2,}$/.test(labels[labels.length - 1]);
}

/** The issuer as the gate writes it for a person (src/http/gate.ts, GateUser.issuer): one spelling for Google, the v2 form for an Entra tenant. */
function personIssuer(iss: string): string {
  if (isGoogleIssuer(iss)) return 'https://accounts.google.com';
  const tenant = entraTenantOf(iss);
  if (tenant) return ENTRA_ISSUER(tenant);
  // A Cloudflare Access team issuer as the gate writes it (src/config.ts lowers the team name): any case names the same team.
  const cf = /^https:\/\/([A-Za-z0-9-]{1,63}\.cloudflareaccess\.com)$/i.exec(iss);
  return cf ? cloudflareIssuer(cf[1].toLowerCase()) : iss;
}

/**
 * AUTH_ADMINS, AUTH_ADMIN_ROLE and AUTH_DEFAULT_ROLE (src/roles.ts). An admin is named by the token's issuer and subject
 * (`<issuer>|<subject>`, as docs/auth.md lists them per gate), or, for Google, `google:<email>` (it counts only with a
 * verified Workspace domain). An Entra email is never accepted: Entra's guidance is that email must not decide access.
 */
function roleSettings(e: z.infer<typeof EnvSchema>, preset: GatePreset, issues: string[]): RoleSettings {
  const admins: AdminRule[] = [];
  for (const entry of e.AUTH_ADMINS) {
    const g = entry.toLowerCase().startsWith('google:') ? entry.slice(7).toLowerCase() : null;
    const bar = entry.indexOf('|');
    if (g !== null && isPlainEmail(g)) admins.push({ kind: 'google', email: g });
    else if (bar > 0 && /^https:\/\/[\x21-\x7e]+$/.test(entry.slice(0, bar)) && /^[\x21-\x7e]{1,512}$/.test(entry.slice(bar + 1))) {
      admins.push({ kind: 'person', issuer: personIssuer(entry.slice(0, bar)), subject: entry.slice(bar + 1) });
    } else {
      issues.push(`AUTH_ADMINS entry "${entry.slice(0, 80)}" must be <issuer>|<subject> (the signed token's issuer and its subject or, for an Entra ID token, oid; see docs/auth.md) or google:<email>. An Entra email is never used: Entra's guidance is that email must not decide access`);
    }
  }
  let adminAppRole: string | null = null;
  if (e.AUTH_ADMIN_ROLE) {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(e.AUTH_ADMIN_ROLE)) issues.push('AUTH_ADMIN_ROLE must be the value of an Entra app role, e.g. BackScatteR.Admin');
    else if (preset !== 'oidc' || !e.AUTH_ENTRA_TENANT_ID) issues.push('AUTH_ADMIN_ROLE needs AUTH_PROXY=oidc with Entra ID (AUTH_ENTRA_TENANT_ID): only Entra ID tokens carry app roles here');
    else adminAppRole = e.AUTH_ADMIN_ROLE;
  }
  let defaultRole: RoleSettings['defaultRole'] = 'member';
  if (e.AUTH_DEFAULT_ROLE) {
    const r = e.AUTH_DEFAULT_ROLE.toLowerCase();
    if (r === 'member' || r === 'viewer') defaultRole = r;
    else if (r === 'admin') issues.push('AUTH_DEFAULT_ROLE=admin is refused: it would make everyone signed in an admin. Name the admins in AUTH_ADMINS or AUTH_ADMIN_ROLE');
    else issues.push('AUTH_DEFAULT_ROLE must be member or viewer');
  }
  return { admins, adminAppRole, defaultRole };
}

/** AUTH_MODE=proxy settings, validated. See src/http/gate.ts and docs/auth.md. */
function gateSettings(e: z.infer<typeof EnvSchema>, prod: boolean, issues: string[]): GateSettings | null {
  const n = issues.length;
  const preset = e.AUTH_PROXY as GatePreset | undefined;
  if (!preset) {
    issues.push('AUTH_MODE=proxy needs AUTH_PROXY: alb (AWS load balancer), cloudflare (Cloudflare Access), iap (Google IAP) or oidc (an Entra ID / Google ID token from oauth2-proxy or App Service); see docs/auth.md');
    return null;
  }
  const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
  const headers = e.AUTH_PROXY_HEADER.length ? lower(e.AUTH_PROXY_HEADER) : GATE_HEADERS[preset];
  for (const h of headers) {
    if (!HEADER_NAME_RE.test(h)) issues.push(`AUTH_PROXY_HEADER "${h}" is not a header name`);
    if (UNSIGNED_IDENTITY_HEADERS.includes(h)) issues.push(`AUTH_PROXY_HEADER "${h}" is not a signed token header and cannot be trusted`);
  }
  let testKeys: string | null = null;
  if (e.AUTH_KEYS_URL && !prod) {
    // (In production both test switches are refused for every auth mode, in loadConfig.)
    if (!e.AUTH_ALLOW_TEST_ENDPOINTS) issues.push('AUTH_KEYS_URL is for test doubles: it needs AUTH_ALLOW_TEST_ENDPOINTS=true');
    else {
      try {
        const u = new URL(e.AUTH_KEYS_URL);
        if (!(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname.replace(/^\[|\]$/g, ''))))) issues.push('AUTH_KEYS_URL must be https, or http on a loopback address');
        testKeys = e.AUTH_KEYS_URL.replace(/\/$/, '');
      } catch {
        issues.push('AUTH_KEYS_URL is not a URL');
      }
    }
  }
  const allowedDomains = lower(e.AUTH_ALLOWED_DOMAINS);
  const allowedEmails = lower(e.AUTH_ALLOWED_EMAILS);
  for (const d of allowedDomains) if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) || d.includes('@')) issues.push(`AUTH_ALLOWED_DOMAINS entry "${d}" is not a domain (e.g. example.com)`);
  for (const m of allowedEmails) if (!/^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(m)) issues.push(`AUTH_ALLOWED_EMAILS entry "${m}" is not an email address`);
  let scopes: Scope[] = [...SCOPES];
  if (e.AUTH_USER_SCOPES) {
    const parts = e.AUTH_USER_SCOPES.split('+').map((x) => x.trim().toLowerCase());
    if (!parts.every((x) => (SCOPES as readonly string[]).includes(x))) issues.push('AUTH_USER_SCOPES must be scopes joined by +, e.g. read+locate (read | locate | ask). admin is never given to everyone signed in: name the admins in AUTH_ADMINS or AUTH_ADMIN_ROLE');
    else scopes = [...new Set(parts)] as Scope[];
  }
  const roles = roleSettings(e, preset, issues);
  const s: GateSettings = { preset, headers, alb: null, cloudflare: null, iap: null, entra: null, google: null, allowedDomains, allowedEmails, scopes, roles, skewS: 60 };

  if (preset === 'alb') {
    const m = e.AUTH_ALB_ARN ? ALB_ARN_RE.exec(e.AUTH_ALB_ARN) : null;
    if (!m) issues.push('AUTH_PROXY=alb needs AUTH_ALB_ARN, the load balancer ARN (arn:aws:elasticloadbalancing:<region>:<account>:loadbalancer/app/<name>/<id>); the token must be signed by it');
    else if (m[1] === 'aws-cn') issues.push('AUTH_PROXY=alb: the China partition is not supported (its key endpoint is not documented here)');
    for (const i of e.AUTH_ALB_ISSUER) {
      if (!/^https:\/\/\S+$/.test(i)) issues.push(`AUTH_ALB_ISSUER "${i}" must be an identity provider issuer URL, e.g. https://login.microsoftonline.com/<tenant id>/v2.0`);
      if (/^https:\/\/login\.microsoftonline\.com\/(common|organizations|consumers)\//i.test(i)) issues.push('AUTH_ALB_ISSUER: "common", "organizations" and "consumers" are refused; use https://login.microsoftonline.com/<tenant id>/v2.0');
    }
    for (const c of e.AUTH_ALB_CLIENT_ID) if (!/^[\x21-\x7e]{1,256}$/.test(c)) issues.push('AUTH_ALB_CLIENT_ID must be the OIDC client ID set on the listener rule (printable characters, no spaces)');
    if (e.AUTH_ALB_ISSUER.some((i) => isGoogleIssuer(i)) && !allowedDomains.length && !allowedEmails.length) issues.push('AUTH_ALB_ISSUER includes Google: set AUTH_ALLOWED_DOMAINS to your Google Workspace domain(s) (checked against the signed hd claim) or AUTH_ALLOWED_EMAILS, or any Google account could sign in');
    // In production the ALB preset does not run on the ARN alone: the identity provider and the OIDC client are pinned too.
    if (prod && !e.AUTH_ALB_ISSUER.length) issues.push('AUTH_PROXY=alb in production needs AUTH_ALB_ISSUER, the identity provider the load balancer signs in with (e.g. https://login.microsoftonline.com/<tenant id>/v2.0)');
    if (prod && !e.AUTH_ALB_CLIENT_ID.length) issues.push("AUTH_PROXY=alb in production needs AUTH_ALB_CLIENT_ID, the OIDC client ID set on the listener rule (the signed token's client value is checked against it). On EKS this is new: re-run ./deploy.sh apply with the current deploy.sh, which writes it from clientID in oidc.env; elsewhere set it to that client ID");
    if (m) s.alb = { arn: e.AUTH_ALB_ARN!, region: m[2], issuers: e.AUTH_ALB_ISSUER, clients: e.AUTH_ALB_CLIENT_ID, keysBase: testKeys ?? albKeysBase(m[2]) };
  } else if (preset === 'cloudflare') {
    const team = fromFirstSlashOnLine((e.AUTH_CF_TEAM ?? '').replace(/^https:\/\//, '')).toLowerCase();
    const host = team.includes('.') ? team : team ? `${team}.cloudflareaccess.com` : '';
    if (!/^[a-z0-9-]{1,63}\.cloudflareaccess\.com$/.test(host)) issues.push('AUTH_PROXY=cloudflare needs AUTH_CF_TEAM, your Zero Trust team name or <team>.cloudflareaccess.com');
    if (!e.AUTH_CF_AUD || !/^[A-Za-z0-9]{16,128}$/.test(e.AUTH_CF_AUD)) issues.push('AUTH_PROXY=cloudflare needs AUTH_CF_AUD, the Access application\'s Application Audience (AUD) tag');
    if (host && e.AUTH_CF_AUD) s.cloudflare = { issuer: cloudflareIssuer(host), aud: e.AUTH_CF_AUD, jwks: testKeys ?? cloudflareJwks(host) };
  } else if (preset === 'iap') {
    const aud = e.AUTH_IAP_AUDIENCE ?? '';
    if (!/^\/projects\/\d+\/(apps\/[a-z0-9-]+|global\/backendServices\/\d+|locations\/[a-z0-9-]+\/services\/[a-z0-9-]+)$/.test(aud)) {
      issues.push('AUTH_PROXY=iap needs AUTH_IAP_AUDIENCE: /projects/<number>/global/backendServices/<id>, /projects/<number>/apps/<project id> or /projects/<number>/locations/<region>/services/<name>');
    } else s.iap = { aud, jwks: testKeys ?? IAP_JWKS };
  } else {
    const t = e.AUTH_ENTRA_TENANT_ID;
    const c = e.AUTH_ENTRA_CLIENT_ID;
    if (t || c) {
      if (!t || !GUID_RE.test(t)) issues.push('AUTH_ENTRA_TENANT_ID must be your tenant ID (a GUID). "common", "organizations" and "consumers" are refused: any Microsoft account could sign in');
      if (!c || !GUID_RE.test(c)) issues.push('AUTH_ENTRA_CLIENT_ID must be the app registration\'s Application (client) ID (a GUID)');
      if (t && c && GUID_RE.test(t) && GUID_RE.test(c)) {
        const tl = t.toLowerCase();
        s.entra = { tenant: tl, clientId: c.toLowerCase(), jwks: testKeys ?? ENTRA_JWKS(tl), jwksV1: testKeys ?? ENTRA_JWKS_V1(tl) };
      }
    }
    const g = e.AUTH_GOOGLE_CLIENT_ID;
    if (g) {
      if (!/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(g)) issues.push('AUTH_GOOGLE_CLIENT_ID must be an OAuth client ID (<number>-<id>.apps.googleusercontent.com)');
      else s.google = { clientId: g, jwks: testKeys ?? GOOGLE_JWKS };
      if (!allowedDomains.length) issues.push('AUTH_GOOGLE_CLIENT_ID needs AUTH_ALLOWED_DOMAINS, your Google Workspace domain(s): the token\'s hd claim must be one of them, or any Google account could sign in');
    }
    if (!t && !c && !g) issues.push('AUTH_PROXY=oidc needs AUTH_ENTRA_TENANT_ID + AUTH_ENTRA_CLIENT_ID, and/or AUTH_GOOGLE_CLIENT_ID + AUTH_ALLOWED_DOMAINS');
  }
  if (issues.length === n) adminsReachable(s, issues);
  return issues.length > n ? null : s;
}

/**
 * An AUTH_ADMINS entry this gate can never match would start without a word and never make anyone an admin: refused, with
 * the issuers this gate does sign people in with. An ALB with no issuer pinned (outside production) may sign in with any.
 */
function adminsReachable(s: GateSettings, issues: string[]): void {
  const GOOGLE = 'https://accounts.google.com';
  // null: any issuer (an ALB that pins none)
  const issuers: string[] | null =
    s.alb ? (s.alb.issuers.length ? s.alb.issuers.map(personIssuer) : null)
    : s.cloudflare ? [s.cloudflare.issuer]
    : s.iap ? [IAP_ISSUER]
    : [...(s.entra ? [ENTRA_ISSUER(s.entra.tenant)] : []), ...(s.google ? [GOOGLE] : [])];
  // An exact match against each issuer (not a substring of a URL).
  const google = issuers === null || issuers.some((i) => i === GOOGLE || i === IAP_ISSUER);
  const names = (issuers ?? []).join(', ');
  for (const a of s.roles.admins) {
    if (a.kind === 'google' && !google) {
      issues.push(`AUTH_ADMINS entry "google:${a.email}" can never take effect: this gate (AUTH_PROXY=${s.preset}) signs nobody in with Google (it signs in with ${names}). Name the admin by issuer and subject instead`);
    } else if (a.kind === 'person' && issuers !== null && !issuers.includes(a.issuer)) {
      const tenant = entraTenantOf(a.issuer);
      const why = tenant && issuers.some((i) => entraTenantOf(i)) ? `another Entra tenant (${tenant})` : `an issuer this gate never signs anyone in with`;
      issues.push(`AUTH_ADMINS entry "${a.issuer.slice(0, 120)}|..." names ${why}; this gate (AUTH_PROXY=${s.preset}) signs people in with ${names}, so the entry can never take effect`);
    }
  }
}

export type AuthResult = { ok: true; keyId: string; scopes: Scope[] } | { ok: false };

/**
 * Constant-time check of a presented key against every configured key (sha256 digests compared with
 * timingSafeEqual, no early exit, so timing does not reveal which key or how many keys matched).
 */
export function verifyApiKey(config: Config, presented: string | null | undefined): AuthResult {
  if (config.auth.mode === 'disabled' || config.auth.mode === 'local' || config.auth.mode === 'lan') return { ok: true, keyId: 'anon', scopes: [...SCOPES] };
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 512) return { ok: false };
  const h = hashKey(presented);
  let match = -1;
  for (let i = 0; i < config.auth.keyHashes.length; i++) {
    if (timingSafeEqual(h, config.auth.keyHashes[i]) && match < 0) match = i;
  }
  return match >= 0 ? { ok: true, keyId: config.auth.keyIds[match], scopes: config.auth.keyScopes[match] ?? [...SCOPES] } : { ok: false };
}

/** The wire API the agent uses: the Anthropic Messages API, or AGENT_API on Bedrock Mantle. */
export function agentApi(c: Config): 'chat' | 'responses' | 'messages' {
  return c.ai.provider === 'anthropic' ? 'messages' : c.ai.api;
}

/**
 * Can the AI second opinion run here? Only with AI_PROVIDER=anthropic, an Anthropic key and REVIEW_ENABLED=true.
 * The gpt-oss models on Bedrock Mantle read no images, so Bedrock Mantle never gets the review (no text-only fallback).
 */
export function reviewAvailable(c: Config): { available: boolean; reason: string | null } {
  if (c.ai.provider !== 'anthropic') return { available: false, reason: c.ai.provider === 'off' ? 'AI_PROVIDER is off' : 'the review runs on the Anthropic API only (AI_PROVIDER=anthropic)' };
  if (!c.ai.apiKey) return { available: false, reason: 'no Anthropic API key is set' };
  if (!c.ai.review.enabled) return { available: false, reason: 'REVIEW_ENABLED is not true' };
  return { available: true, reason: null };
}

/** Configuration safe to print or return from /v1/status. */
export function redactedConfig(c: Config): Record<string, unknown> {
  return {
    version: c.version,
    environment: c.environment,
    host: c.host,
    port: c.port,
    auth: {
      mode: c.auth.mode,
      keys: c.auth.keyIds.length,
      ...(c.auth.mode === 'lan' ? { lanHosts: c.auth.lanHosts } : {}),
      ...(c.auth.gate
        ? {
            gate: c.auth.gate.preset,
            issuers: c.auth.gate.alb ? c.auth.gate.alb.issuers : [c.auth.gate.entra ? 'entra' : null, c.auth.gate.google ? 'google' : null].filter(Boolean),
            allowedDomains: c.auth.gate.allowedDomains,
            allowedEmails: c.auth.gate.allowedEmails.length,
            userScopes: c.auth.gate.scopes,
            roles: { admins: c.auth.gate.roles.admins.length, adminAppRole: c.auth.gate.roles.adminAppRole, defaultRole: c.auth.gate.roles.defaultRole },
          }
        : {}),
    },
    audit: c.auditLog ? 'file' : 'log',
    defaultUnits: c.defaultUnits,
    maxUploadMb: c.maxUploadMb,
    traceTtlMin: Math.round(c.traceTtlMs / 60000),
    persist: c.persistDir ? 'disk' : 'memory',
    // Only whether one is configured, and only when it is (so a service without one prints exactly what it printed before).
    ...(c.database ? { database: 'configured', store: { org: c.database.orgSlug, migrate: c.database.migrate, retentionDays: c.database.retentionDays, quotaPerPerson: c.database.quotaPerPerson, bytesPerPerson: c.database.bytesPerPerson, peopleMax: c.database.peopleMax, statsPerPerson: c.database.statsPerPerson, statsRawDays: c.database.statsRawDays, statsDailyDays: c.database.statsDailyDays } } : {}),
    publicUrl: c.publicUrl,
    legal: c.legal,
    ai: { provider: c.ai.provider, model: c.ai.model, api: agentApi(c), maxSteps: c.ai.maxSteps, keySet: !!c.ai.apiKey },
    mcpFileRoot: c.mcpFileRoot ? 'set' : 'unset',
    corsOrigins: c.corsOrigins,
  };
}

/** Load KEY=VALUE pairs from ./.env into process.env (existing variables win). Used by the entry points only. */
export function loadDotEnv(path = resolve(process.cwd(), '.env')): void {
  if (!existsSync(path)) return;
  try {
    const p = process as unknown as { loadEnvFile?: (p: string) => void };
    if (typeof p.loadEnvFile === 'function') {
      const before = { ...process.env };
      p.loadEnvFile(path);
      for (const [k, v] of Object.entries(before)) process.env[k] = v;
    }
  } catch {
    /* a malformed .env is reported by loadConfig when values are wrong */
  }
}
