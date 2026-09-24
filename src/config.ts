/**
 * Environment configuration, validated with zod. Every setting the service reads comes through here.
 * Secrets (API_KEYS, BEDROCK_API_KEY) are never logged: use redactedConfig() for anything printed.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { parseIdList } from './drive/refs.js';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export type Environment = 'development' | 'production';

/** Per-key scopes: read (status, routes, own traces), locate (upload, locate, MCP tools), ask (the AI agent). */
export const SCOPES = ['read', 'locate', 'ask'] as const;
export type Scope = (typeof SCOPES)[number];

export interface Config {
  version: string;
  port: number;
  host: string;
  environment: Environment;
  allowInsecure: boolean;
  trustProxy: boolean;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  auth: {
    mode: 'apikey' | 'disabled';
    /** sha256 digests of the configured keys (the plain keys are not kept). */
    keyHashes: Buffer[];
    keyIds: string[];
    /** scopes per key, same order as keyHashes (a key without ":scopes" gets all of them) */
    keyScopes: Scope[][];
  };
  maxUploadMb: number;
  maxUploadBytes: number;
  traceTtlMs: number;
  traceMax: number;
  traceMaxBytes: number;
  traceMaxPerKey: number;
  persistDir: string | null;
  analyze: { workers: number; timeoutMs: number; queue: number; perKey: number };
  ask: { deadlineMs: number; maxConcurrent: number; maxPerKey: number };
  auditLog: string | null;
  plantProviders: string[];
  routesDir: string | null;
  ai: {
    provider: 'bedrock_mantle' | 'off';
    baseUrl: string;
    apiKey: string | null;
    model: string;
    api: 'chat' | 'responses';
    maxSteps: number;
    timeoutMs: number;
    retries: number;
    allowNonAws: boolean;
    reasoningEffort: 'low' | 'medium' | 'high';
    maxOutputTokens: number;
  };
  mcpFileRoot: string | null;
  corsOrigins: string[];
  rateLimit: { perMin: number; burst: number };
  /** POST /v1/vetro/webhook/<secret>: sha256 of the secret, or null when the receiver is off. */
  vetroWebhook: { secretHash: Buffer | null };
  drive: DriveSettings;
}

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super('Invalid configuration:\n  - ' + issues.join('\n  - '));
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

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

const intStr = (dflt: number, min: number, max: number) =>
  z
    .string()
    .trim()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return dflt;
      if (!/^-?\d+$/.test(v)) {
        ctx.addIssue({ code: 'custom', message: 'expected an integer' });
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
  ENVIRONMENT: z.enum(['development', 'production']).optional().default('development'),
  AUTH_MODE: z.enum(['apikey', 'disabled']).optional().default('apikey'),
  ALLOW_INSECURE: boolStr(false),
  TRUST_PROXY: boolStr(false),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional().default('info'),
  API_KEYS: listStr,
  MAX_UPLOAD_MB: intStr(20, 1, 200),
  TRACE_TTL_MIN: intStr(60, 1, 7 * 24 * 60),
  TRACE_MAX: intStr(200, 1, 100000),
  TRACE_MAX_MB: intStr(512, 16, 65536),
  TRACE_MAX_PER_KEY: intStr(50, 1, 100000),
  PERSIST_DIR: optStr,
  ANALYZE_WORKERS: intStr(2, 1, 32),
  ANALYZE_TIMEOUT_MS: intStr(10000, 500, 120000),
  ANALYZE_QUEUE: intStr(16, 1, 1000),
  ANALYZE_PER_KEY: intStr(4, 1, 1000),
  AGENT_DEADLINE_MS: intStr(90000, 5000, 900000),
  ASK_MAX_CONCURRENT: intStr(4, 1, 1000),
  ASK_MAX_PER_KEY: intStr(2, 1, 1000),
  AUDIT_LOG: optStr,
  PLANT_PROVIDERS: z.string().optional().transform((v) => {
    const list = (v ?? 'backscatter,file,vetro').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    return list.length ? list : ['backscatter', 'file', 'vetro'];
  }),
  ROUTES_DIR: optStr,
  AI_PROVIDER: z.enum(['bedrock_mantle', 'off']).optional().default('off'),
  BEDROCK_MANTLE_BASE_URL: z.string().trim().optional().transform((v) => v || DEFAULT_BEDROCK_BASE_URL),
  BEDROCK_API_KEY: optStr,
  BEDROCK_MODEL: z.string().trim().optional().transform((v) => v || 'openai.gpt-oss-20b'),
  AGENT_API: z.enum(['chat', 'responses']).optional().default('chat'),
  AGENT_MAX_STEPS: intStr(8, 2, 30),
  AGENT_TIMEOUT_MS: intStr(30000, 1000, 600000),
  AGENT_RETRIES: intStr(3, 0, 8),
  AGENT_ALLOW_NON_AWS: boolStr(false),
  AGENT_REASONING_EFFORT: z.enum(['low', 'medium', 'high']).optional().default('low'),
  AGENT_MAX_OUTPUT_TOKENS: intStr(4096, 256, 65536),
  MCP_FILE_ROOT: optStr,
  CORS_ORIGINS: listStr,
  RATE_LIMIT_PER_MIN: intStr(120, 1, 100000),
  RATE_LIMIT_BURST: intStr(60, 1, 100000),
  VETRO_WEBHOOK_SECRET: optStr,
  GDRIVE_SERVICE_ACCOUNT_FILE: optStr,
  GDRIVE_IMPERSONATE: optStr,
  GDRIVE_OAUTH_CLIENT_FILE: optStr,
  GDRIVE_TOKEN_FILE: optStr,
  GDRIVE_FOLDER_IDS: optStr,
  GDRIVE_DRIVE_IDS: optStr,
  GDRIVE_ALLOW_TEST_ENDPOINTS: boolStr(false),
  GDRIVE_API_BASE: optStr,
  GDRIVE_TOKEN_URL: optStr,
  GDRIVE_AUTH_URL: optStr,
});

export const GOOGLE_DRIVE_API = 'https://www.googleapis.com';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
/** Read-only: list, read metadata and download. Nothing is ever written to Drive. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

export interface DriveSettings {
  /** service_account: a key file (optionally impersonating a user); oauth: a user's refresh token from `bsx drive login` */
  mode: 'off' | 'service_account' | 'oauth';
  serviceAccountFile: string | null;
  impersonate: string | null;
  oauthClientFile: string | null;
  tokenFile: string | null;
  /** The only folders (and shared drives) files may be read from, with everything under them. */
  folderIds: string[];
  driveIds: string[];
  apiBase: string;
  tokenUrl: string;
  authUrl: string;
}

/** Exactly localhost, ::1 or a dotted 127.x.y.z address (no "127.evil.example"). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every((o) => Number(o) <= 255);
}

/** "key" or "key:scope1+scope2". A suffix that is not all known scopes is part of the key. */
export function parseKeyEntry(entry: string): { key: string; scopes: Scope[] } {
  const i = entry.lastIndexOf(':');
  if (i > 0) {
    const tail = entry.slice(i + 1).split('+').map((x) => x.trim().toLowerCase());
    if (tail.length && tail.every((x) => (SCOPES as readonly string[]).includes(x))) {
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

  // Auth
  if (opts.local) {
    e.AUTH_MODE = 'disabled';
    e.API_KEYS = [];
  } else if (e.AUTH_MODE === 'disabled') {
    if (prod && !e.ALLOW_INSECURE) issues.push('AUTH_MODE=disabled is refused in production (set ALLOW_INSECURE=true only for an isolated test deployment)');
    if (!isLoopbackHost(e.HOST) && !e.ALLOW_INSECURE) issues.push(`AUTH_MODE=disabled with HOST=${e.HOST} would expose an open API; bind to 127.0.0.1 or set API_KEYS`);
  } else {
    if (e.API_KEYS.length === 0) issues.push('AUTH_MODE=apikey needs at least one key in API_KEYS (comma separated), e.g. from `openssl rand -hex 24`');
    for (const [i, k] of e.API_KEYS.map((x) => parseKeyEntry(x).key).entries()) {
      if (k.length < 16) issues.push(`API_KEYS entry ${i + 1} is shorter than 16 characters`);
      if (/\s/.test(k)) issues.push(`API_KEYS entry ${i + 1} contains whitespace`);
    }
  }

  // AI
  if (e.AGENT_ALLOW_NON_AWS && prod && !e.ALLOW_INSECURE) issues.push('AGENT_ALLOW_NON_AWS=true is for local test doubles and is refused in production');
  if (!e.AGENT_ALLOW_NON_AWS && !BEDROCK_MANTLE_URL_RE.test(e.BEDROCK_MANTLE_BASE_URL)) {
    issues.push('BEDROCK_MANTLE_BASE_URL must be https://bedrock-mantle.<region>.api.aws/v1 (set AGENT_ALLOW_NON_AWS=true only for a local test double)');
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
  if (e.AI_PROVIDER === 'bedrock_mantle' && !e.BEDROCK_API_KEY) issues.push('AI_PROVIDER=bedrock_mantle needs BEDROCK_API_KEY');
  if (!/^[A-Za-z0-9._:\-/]{1,128}$/.test(e.BEDROCK_MODEL)) issues.push('BEDROCK_MODEL has unexpected characters');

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

  // Paths
  const absOrNull = (p: string | null) => (p ? (isAbsolute(p) ? p : resolve(process.cwd(), p)) : null);
  const persistDir = absOrNull(e.PERSIST_DIR);
  const mcpFileRoot = absOrNull(e.MCP_FILE_ROOT);
  if (mcpFileRoot && (mcpFileRoot === '/' || mcpFileRoot === resolve('/'))) issues.push('MCP_FILE_ROOT must not be the filesystem root');

  for (const p of e.PLANT_PROVIDERS) if (!/^[a-z0-9_-]{1,32}$/.test(p)) issues.push(`PLANT_PROVIDERS entry "${p}" is not a provider name`);

  const keys = e.API_KEYS.map(parseKeyEntry);
  if (new Set(keys.map((k) => k.key)).size !== keys.length) issues.push('API_KEYS has a duplicate key');
  const auditLog = absOrNull(e.AUDIT_LOG);

  // VETRO webhook receiver: the secret is the only thing protecting it (the Guides describe no signature)
  if (e.VETRO_WEBHOOK_SECRET !== null) {
    if (e.VETRO_WEBHOOK_SECRET.length < 32) issues.push('VETRO_WEBHOOK_SECRET must be at least 32 characters (e.g. `openssl rand -hex 24`)');
    if (!/^[A-Za-z0-9_-]+$/.test(e.VETRO_WEBHOOK_SECRET)) issues.push('VETRO_WEBHOOK_SECRET must be URL safe: letters, digits, _ and - only (it is a path segment)');
  }

  // Google Drive (read-only source of .sor files)
  const drive = driveSettings(e, prod, absOrNull, issues);

  if (issues.length) throw new ConfigError(issues);

  return {
    version: readVersion(),
    port: e.PORT,
    host: e.HOST,
    environment: e.ENVIRONMENT,
    allowInsecure: e.ALLOW_INSECURE,
    trustProxy: e.TRUST_PROXY,
    logLevel: e.LOG_LEVEL,
    auth: {
      mode: e.AUTH_MODE,
      keyHashes: e.AUTH_MODE === 'apikey' ? keys.map((k) => hashKey(k.key)) : [],
      keyIds: e.AUTH_MODE === 'apikey' ? keys.map((k) => keyIdOf(k.key)) : [],
      keyScopes: e.AUTH_MODE === 'apikey' ? keys.map((k) => k.scopes) : [],
    },
    maxUploadMb: e.MAX_UPLOAD_MB,
    maxUploadBytes: e.MAX_UPLOAD_MB * 1024 * 1024,
    traceTtlMs: e.TRACE_TTL_MIN * 60_000,
    traceMax: e.TRACE_MAX,
    traceMaxBytes: e.TRACE_MAX_MB * 1024 * 1024,
    traceMaxPerKey: e.TRACE_MAX_PER_KEY,
    persistDir,
    analyze: { workers: e.ANALYZE_WORKERS, timeoutMs: e.ANALYZE_TIMEOUT_MS, queue: e.ANALYZE_QUEUE, perKey: e.ANALYZE_PER_KEY },
    ask: { deadlineMs: e.AGENT_DEADLINE_MS, maxConcurrent: e.ASK_MAX_CONCURRENT, maxPerKey: e.ASK_MAX_PER_KEY },
    auditLog,
    plantProviders: e.PLANT_PROVIDERS,
    routesDir: absOrNull(e.ROUTES_DIR),
    ai: {
      provider: e.AI_PROVIDER,
      baseUrl: e.BEDROCK_MANTLE_BASE_URL.replace(/\/$/, ''),
      apiKey: e.BEDROCK_API_KEY,
      model: e.BEDROCK_MODEL,
      api: e.AGENT_API,
      maxSteps: e.AGENT_MAX_STEPS,
      timeoutMs: e.AGENT_TIMEOUT_MS,
      retries: e.AGENT_RETRIES,
      allowNonAws: e.AGENT_ALLOW_NON_AWS,
      reasoningEffort: e.AGENT_REASONING_EFFORT,
      maxOutputTokens: e.AGENT_MAX_OUTPUT_TOKENS,
    },
    mcpFileRoot,
    corsOrigins: cors,
    rateLimit: { perMin: e.RATE_LIMIT_PER_MIN, burst: e.RATE_LIMIT_BURST },
    vetroWebhook: { secretHash: e.VETRO_WEBHOOK_SECRET ? hashKey(e.VETRO_WEBHOOK_SECRET) : null },
    drive,
  };
}

function driveSettings(e: z.infer<typeof EnvSchema>, prod: boolean, abs: (p: string | null) => string | null, issues: string[]): DriveSettings {
  const sa = abs(e.GDRIVE_SERVICE_ACCOUNT_FILE);
  const client = abs(e.GDRIVE_OAUTH_CLIENT_FILE);
  const token = abs(e.GDRIVE_TOKEN_FILE);
  if (sa && (client || token)) issues.push('Google Drive: set GDRIVE_SERVICE_ACCOUNT_FILE or GDRIVE_OAUTH_CLIENT_FILE + GDRIVE_TOKEN_FILE, not both');
  if (client && !token) issues.push('Google Drive: GDRIVE_OAUTH_CLIENT_FILE needs GDRIVE_TOKEN_FILE (where `bsx drive login` keeps the refresh token)');
  if (token && !client) issues.push('Google Drive: GDRIVE_TOKEN_FILE needs GDRIVE_OAUTH_CLIENT_FILE (the OAuth client the token was issued to)');
  if (e.GDRIVE_IMPERSONATE && !sa) issues.push('Google Drive: GDRIVE_IMPERSONATE works only with GDRIVE_SERVICE_ACCOUNT_FILE (domain-wide delegation)');
  if (e.GDRIVE_IMPERSONATE && !/^[^\s@]{1,64}@[^\s@]{1,190}$/.test(e.GDRIVE_IMPERSONATE)) issues.push('Google Drive: GDRIVE_IMPERSONATE must be a user email address');
  const folders = parseIdList(e.GDRIVE_FOLDER_IDS);
  const drives = parseIdList(e.GDRIVE_DRIVE_IDS);
  for (const b of [...folders.bad, ...drives.bad]) issues.push(`Google Drive: "${b}" is not a Drive folder id, shared drive id or link`);
  // Test doubles only: these URLs receive the credentials, so they are locked to Google unless explicitly overridden outside production.
  const overridden = [e.GDRIVE_API_BASE, e.GDRIVE_TOKEN_URL, e.GDRIVE_AUTH_URL].some(Boolean);
  if (overridden && !e.GDRIVE_ALLOW_TEST_ENDPOINTS) issues.push('Google Drive: GDRIVE_API_BASE / GDRIVE_TOKEN_URL / GDRIVE_AUTH_URL are for local test doubles and need GDRIVE_ALLOW_TEST_ENDPOINTS=true');
  if (e.GDRIVE_ALLOW_TEST_ENDPOINTS && prod) issues.push('Google Drive: GDRIVE_ALLOW_TEST_ENDPOINTS=true is refused in production');
  for (const [k, v] of [['GDRIVE_API_BASE', e.GDRIVE_API_BASE], ['GDRIVE_TOKEN_URL', e.GDRIVE_TOKEN_URL], ['GDRIVE_AUTH_URL', e.GDRIVE_AUTH_URL]] as const) {
    if (!v) continue;
    try {
      const u = new URL(v);
      if (u.username || u.password) issues.push(`Google Drive: ${k} must not carry credentials`);
      if (!(u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname.replace(/^\[|\]$/g, ''))))) issues.push(`Google Drive: ${k} must be https, or http on a loopback address`);
    } catch {
      issues.push(`Google Drive: ${k} is not a URL`);
    }
  }
  return {
    mode: sa ? 'service_account' : client && token ? 'oauth' : 'off',
    serviceAccountFile: sa,
    impersonate: e.GDRIVE_IMPERSONATE,
    oauthClientFile: client,
    tokenFile: token,
    folderIds: folders.ids,
    driveIds: drives.ids,
    apiBase: (e.GDRIVE_ALLOW_TEST_ENDPOINTS && e.GDRIVE_API_BASE ? e.GDRIVE_API_BASE : GOOGLE_DRIVE_API).replace(/\/+$/, ''),
    tokenUrl: e.GDRIVE_ALLOW_TEST_ENDPOINTS && e.GDRIVE_TOKEN_URL ? e.GDRIVE_TOKEN_URL : GOOGLE_TOKEN_URL,
    authUrl: e.GDRIVE_ALLOW_TEST_ENDPOINTS && e.GDRIVE_AUTH_URL ? e.GDRIVE_AUTH_URL : GOOGLE_AUTH_URL,
  };
}

export type AuthResult = { ok: true; keyId: string; scopes: Scope[] } | { ok: false };

/**
 * Constant-time check of a presented key against every configured key (sha256 digests compared with
 * timingSafeEqual, no early exit, so timing does not reveal which key or how many keys matched).
 */
export function verifyApiKey(config: Config, presented: string | null | undefined): AuthResult {
  if (config.auth.mode === 'disabled') return { ok: true, keyId: 'anon', scopes: [...SCOPES] };
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 512) return { ok: false };
  const h = hashKey(presented);
  let match = -1;
  for (let i = 0; i < config.auth.keyHashes.length; i++) {
    if (timingSafeEqual(h, config.auth.keyHashes[i]) && match < 0) match = i;
  }
  return match >= 0 ? { ok: true, keyId: config.auth.keyIds[match], scopes: config.auth.keyScopes[match] ?? [...SCOPES] } : { ok: false };
}

/** Configuration safe to print or return from /v1/status. */
export function redactedConfig(c: Config): Record<string, unknown> {
  return {
    version: c.version,
    environment: c.environment,
    host: c.host,
    port: c.port,
    auth: { mode: c.auth.mode, keys: c.auth.keyIds.length },
    audit: c.auditLog ? 'file' : 'log',
    maxUploadMb: c.maxUploadMb,
    traceTtlMin: Math.round(c.traceTtlMs / 60000),
    persist: c.persistDir ? 'disk' : 'memory',
    plantProviders: c.plantProviders,
    ai: { provider: c.ai.provider, model: c.ai.model, api: c.ai.api, maxSteps: c.ai.maxSteps, keySet: !!c.ai.apiKey },
    mcpFileRoot: c.mcpFileRoot ? 'set' : 'unset',
    corsOrigins: c.corsOrigins,
    vetroWebhook: c.vetroWebhook.secretHash ? 'on' : 'off',
    drive: { mode: c.drive.mode, folders: c.drive.folderIds.length, sharedDrives: c.drive.driveIds.length },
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
