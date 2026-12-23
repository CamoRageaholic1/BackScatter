/**
 * Fastify app: REST API, the web page, OpenAPI, and the MCP Streamable HTTP endpoint.
 * Auth (API key, sign-in gate, or local only) on everything except GET /healthz (liveness, and readiness with ?ready=1),
 * the page shell and the favicon: there is no other unauthenticated path. Consistent JSON errors,
 * request ids, security headers, per-key rate limit, and no secrets or file contents in logs.
 */
import { randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import multipart from '@fastify/multipart';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { ZodError, type z } from 'zod';
import { ask } from '../agent/index.js';
import { deterministicAsk } from '../agent/deterministic.js';
import { reviewTrace } from '../agent/review.js';
import type { Config, Scope } from '../config.js';
import { agentApi, describeTrustProxy, RATE_COST, redactedConfig, reviewAvailable, verifyApiKey } from '../config.js';
import { createMcpServer } from '../mcp/server.js';
import { DEFAULT_ORG_ID, personIdentity, personPrincipal, principalFor, type Principal } from '../principal.js';
import { ADMIN_SCOPE, roleAndSource, scopesForRole } from '../roles.js';
import { isStorageFull, type BlobStore } from '../blob-store.js';
import { openBackbone, type Backbone, type SweepResult } from '../db/backbone.js';
import { DbError, toDbError, type Db } from '../db/db.js';
import type { AdmitInfo } from '../db/principals.js';
import { erasePerson, listPeople, setPersonStatus } from '../db/people.js';
import { outcomeCounts, usageCounts, usageWindow, type UsageAction, type UsageOutcome } from '../db/usage.js';
import { TraceStore, type StoredTrace } from '../store.js';
import { MemoryTraceRepo, type TraceRepo } from '../trace-repo.js';
import { cleanFileName, cleanText } from '../tools/sanitize.js';
import {
  analyzeBytes,
  carriedAudit,
  decimate,
  getStored,
  makeAnalyzer,
  publicTrace,
  safePick,
  ServiceError,
  clearLabels,
  setEventLabel,
  traceNotFound,
  viewOf,
  changedWhileAnswering,
} from '../tools/service.js';
import { tracePlot } from '../tools/plot.js';
import { addManualEvent, cable, cableFile, checkCableArgs, checkGradeArgs, compareTraces, fiberFile, gradeStored, listProfiles, measure, measureMany, removeManualEvent, traceQuality, type FileOut } from '../tools/workbench.js';
import { DEFAULT_PROFILE_ID } from '../span/profiles.js';
import { badUnitsMessage, parseUnits, withUnits } from '../units.js';
import type { AuditEvent, Deps, ServiceCtx } from '../tools/types.js';
import { openAudit, RefusalBound, type AuditIo, type AuditSink } from './audit.js';
import { auditNotice } from './startup.js';
import { loadPage } from '../web/page.js';
import { fillLegal, legalFacts, termsVersionOf } from '../web/legal.js';
import { SECURITY_TXT_EXPIRES, SECURITY_TXT_PATH, securityTxt, securityTxtNeedsRenewal } from '../web/security-txt.js';
import { PUBLIC_ASSET_ROUTES, registerAssets } from '../web/assets.js';
import { buildOpenApi } from './openapi.js';
import { AskJsonBody, HealthzQuery, PlotQuery, ReviewBody, CableBody, CableReportBody, ExpectedLengthBody, CompareBody, EventAddBody, EventParam, GradeBody, LabelBody, MeasureBody, QualityQuery, ReportQuery, SamplesQuery, TermsAcceptBody, TraceIdParam, UploadQuery, OutcomeStatsQuery, PeopleQuery, PersonParam, PersonStatusBody, UsageStatsQuery } from './schemas.js';
import { addressKey, BodyBudget, corsHeaders, crossSiteWrite, hostAllowed, JSON_CSP, peerIsLocal, presentedKey, RateLimiter, securityHeaders } from './security.js';
import { Gate, looksLikeJwt, type FetchText } from './gate.js';

export interface AppOptions {
  config: Config;
  deps: Deps;
  /**
   * The stored traces (default: from the configuration: the database driver with DATABASE_URL, else MemoryTraceRepo over
   * a TraceStore). Given, it is used as it is, with no database admission of principals.
   */
  repo?: TraceRepo;
  /** Test hook: with DATABASE_URL set, use this database instead of opening a pool on it (the caller closes it). */
  db?: Db;
  /** Test hook: with DATABASE_URL set, use this blob store instead of the BLOB_DIR folder. */
  blobs?: BlobStore;
  /** Fastify logger option; default: JSON logs at LOG_LEVEL with auth headers redacted. */
  logger?: boolean | Record<string, unknown>;
  /** Test hook: use this client for the agent (OpenAI-compatible for Bedrock Mantle, or Anthropic). */
  modelClient?: OpenAI | Anthropic;
  /** Where the default logger writes (default stdout). */
  logStream?: { write(s: string): void };
  /**
   * Where audit records go without AUDIT_LOG, and where a record goes when the audit file cannot take it (default
   * standard output). With `logger: false` (tests) the default is nowhere, so test runs stay quiet.
   */
  auditStream?: { write(s: string): void } | null;
  /** Test hook: use this audit sink instead of opening AUDIT_LOG. */
  auditSink?: AuditSink;
  /** Test hook: the file operations behind AUDIT_LOG (to make a write fail). */
  auditIo?: Partial<AuditIo>;
  /** Test hook: how the gate fetches signing keys (AUTH_MODE=proxy). */
  gateFetch?: FetchText;
}

declare module 'fastify' {
  interface FastifyRequest {
    keyId: string;
    scopes: Scope[];
    /** How the request was authenticated: an API key, the sign-in gate, or no key needed (local / disabled). */
    via: 'key' | 'gate' | 'none' | 'public';
    /** The signed-in account (AUTH_MODE=proxy through the gate). */
    user: { email: string | null; name: string | null } | null;
    /** Who is asking and whose traces they reach (src/principal.ts); null only on the public paths. */
    principal: Principal | null;
    /** The X-Request-Id the client sent, when it matches the id pattern. Never the request's own id (`req.id` is always the server's). */
    clientRequestId: string | null;
    /** Whose rate-limit bucket this request paid from and how much (POST /mcp pays the rest once it knows the tool); null on the public paths. */
    rate: { key: string; paid: number } | null;
    /** A body counted against the budget without Content-Length on POST /mcp: it reserves more as it arrives (mcpGrowing). */
    bodyHold: { reserved: number; grow: (more: number) => 'key' | 'total' | null } | null;
    /** With a database: the admitted principal's id (principals.id), for the usage statistics and the admin routes. */
    principalId: string | null;
    /** What this request adds to its usage event (src/db/usage.ts), gathered from its audit record and its route. */
    usage: UsageNote | null;
    /** The error code this request was answered with, when it failed (errBody). */
    failCode: string | null;
  }
  interface FastifyInstance {
    /** What main.ts needs to stop the service and reopen the audit file. */
    lifecycle: Lifecycle;
  }
}

export interface Lifecycle {
  /** Stop taking requests (they get 503 shutting_down, except GET /healthz, whose readiness check answers 503 from now on). */
  beginDrain(): void;
  isDraining(): boolean;
  /** Abort every open ask and review through its abort path: each is answered 503 shutting_down. Returns how many. */
  abortRunning(): number;
  /** How many asks and reviews are open. */
  running(): number;
  /** How many requests have reached the request pipeline and not finished (a connection with half a request is not one). */
  activeRequests(): number;
  /** Reopen the audit file (SIGHUP after a rename-based rotation). False when there is no file or it could not be opened. */
  reopenAudit(): boolean;
  auditStats(): ReturnType<AuditSink['stats']>;
  /** Run the retention sweep now (the timer runs it every 10 minutes). Null without a database, or when it failed (logged). */
  sweepRetention(): Promise<SweepResult | null>;
  /** Bytes of request bodies counted as being received now (the BODY_IN_FLIGHT budget), for tests and diagnostics. */
  bodiesHeld(): number;
  /** Write the queued usage statistics now (the queue writes itself every 2 s). Nothing without a database. */
  flushUsage(): Promise<void>;
}

/**
 * The readiness check (GET /healthz?ready=1) asks a configured database at most once per READY_DB_CACHE_MS: probes, or
 * anyone (the path is public), cannot make it run more than one SELECT in that time, and only one runs at once. It waits at
 * most READY_DB_TIMEOUT_MS for the answer, then says not ready: under the 3 s probe timeout of the EKS template.
 */
export const READY_DB_CACHE_MS = 2000;
export const READY_DB_TIMEOUT_MS = 1500;

/** What a request adds to its usage event: fixed words and bounded numbers only (src/db/usage.ts reduces them again). */
interface UsageNote {
  action?: UsageAction;
  ok?: boolean;
  status?: string;
  source?: 'deterministic' | 'model';
  fallback?: boolean;
  outcome?: UsageOutcome | null;
  wavelengthNm?: number | null;
  pulseNs?: number | null;
  aiModel?: string | null;
  /** A refusal the flood bound leaves out (auditRefusal): not counted, not even as its route's failed request. */
  skip?: boolean;
}

/**
 * The action a route's request counts as in the usage statistics when it has no audit record that says (a failed request,
 * a grade). POST /mcp counts only its tool calls, through their audit records (initialize and tools/list are not counted).
 */
const USAGE_ROUTES = new Map<string, UsageAction>([
  ['POST /v1/traces', 'upload'],
  ['POST /v1/ask', 'ask'],
  ['POST /v1/traces/:id/review', 'review'],
  ['DELETE /v1/traces/:id', 'delete'],
  ['DELETE /v1/me/traces', 'delete'],
  ['POST /v1/traces/:id/labels', 'label'],
  ['DELETE /v1/traces/:id/labels', 'label'],
  ['POST /v1/traces/:id/events', 'event_add'],
  ['DELETE /v1/traces/:id/events/:eventId', 'event_remove'],
  ['PUT /v1/traces/:id/expected-length', 'expected_length'],
  ['POST /v1/compare', 'compare'],
  ['POST /v1/cable', 'cable'],
  ['POST /v1/cable/report.pdf', 'export'],
  ['POST /v1/cable/report.csv', 'export'],
  ['POST /v1/traces/:id/grade', 'grade'],
  ['POST /v1/terms/accept', 'terms_accept'],
  ...['report.pdf', 'events.csv', 'labeled.sor', 'plot.png'].flatMap((f) => (['GET', 'HEAD'] as const).map((m): [string, UsageAction] => [`${m} /v1/traces/:id/${f}`, 'export'])),
]);
/** The audit actions that are usage actions too (audit_recovered is the service's own, not a use). */
const USAGE_FROM_AUDIT = new Set<string>(['upload', 'ask', 'review', 'delete', 'mcp_tool', 'label', 'event_add', 'event_remove', 'expected_length', 'export', 'compare', 'cable', 'terms_accept']);

/** The reason an open ask or review is aborted with at shutdown, so its handler can tell it from a client that left. */
const SHUTDOWN_REASON = new Error('shutting_down');
const shutdownError = () => new ServiceError(503, 'shutting_down', 'The service is shutting down and stopped this request. Send it again in a few seconds; another instance will take it.');
const stoppedByShutdown = (signal: AbortSignal) => signal.aborted && signal.reason === SHUTDOWN_REASON;
/** How a request that failed ended, for its audit record: the error's code (the database's is store_unavailable). */
const failedAs = (err: unknown): string => (err instanceof ServiceError ? err.code : err instanceof DbError ? 'store_unavailable' : 'internal_error');

/**
 * The requests that write an audit record: refused with 503 audit_unavailable while the audit file cannot be written. HEAD on
 * an export runs its GET handler (Fastify's HEAD routes), so it writes the record too.
 */
export const AUDITED_ROUTE = /^(POST \/v1\/(traces|ask|compare|cable|cable\/report\.(pdf|csv)|traces\/:id\/(labels|events|review|grade)|terms\/accept|admin\/people\/:personId\/erase)|PUT \/v1\/traces\/:id\/expected-length|PATCH \/v1\/admin\/people\/:personId|DELETE \/v1\/(me\/traces|traces\/:id(\/labels|\/events\/:eventId)?)|(GET|HEAD) \/v1\/(traces\/:id\/(report\.pdf|events\.csv|labeled\.sor|plot\.png)|admin\/people)|POST \/mcp)$/;
/** An upload, a deletion, a change to a trace or an administrator's account change: these records also carry the client's address. */
const WRITE_ACTIONS = new Set<string>(['upload', 'delete', 'label', 'event_add', 'event_remove', 'expected_length', 'person_status', 'erase']);

/**
 * The scope a route needs: read (status, own traces, measuring, grading, exports), locate (upload, labels,
 * hand-added events, delete, MCP; the name is kept so existing keys keep working), ask (AI), admin (everything under
 * /v1/admin, decided first so no admin route can fall through to the read default below).
 * `path` is the route pattern the router matched (`/v1/traces/:id/review`), never the raw request URL: the
 * router decodes `%74races` to `traces`, so only the matched route says what the request will reach.
 */
export function scopeFor(method: string, path: string): Scope {
  if (path === '/v1/admin' || path.startsWith('/v1/admin/')) return ADMIN_SCOPE;
  if (path === '/v1/ask') return 'ask';
  // The AI second opinion holds a model call like /v1/ask.
  if (method === 'POST' && path === '/v1/traces/:id/review') return 'ask';
  if (path === '/mcp') return 'locate';
  if (method === 'DELETE') return 'locate';
  // Labels and hand-added events change what the fault answer rests on.
  if (method === 'POST' && (path === '/v1/traces/:id/labels' || path === '/v1/traces/:id/events')) return 'locate';
  if (method === 'POST' && path === '/v1/traces') return 'locate';
  return 'read';
}

/**
 * The most rows GET /v1/traces returns with a database. TRACE_QUOTA_PER_PERSON cannot be set above it (src/config.ts), so
 * the list always holds every trace a person keeps, and each can be opened from the page or deleted with its row's Delete
 * (DELETE /v1/traces/:id, the locate scope).
 */
export const LIST_MAX_DB = 10000;

/** What the database records for an API key: an admin only with an explicit :admin (from API_KEYS: config). */
function keySeen(scopes: readonly Scope[]): AdmitInfo {
  return { email: null, name: null, role: scopes.includes(ADMIN_SCOPE) ? 'admin' : 'member', roleSource: 'config' };
}

/** The rate-limit cost of a route, from the matched route pattern (see scopeFor). */
export function costFor(method: string, path: string): number {
  const route = `${method} ${path}`;
  return route === 'POST /v1/traces/:id/review' ? RATE_COST.review
    : route.startsWith('POST /v1/ask') ? RATE_COST.ask
    : route.startsWith('POST /v1/cable') ? RATE_COST.cable
    : route === 'POST /v1/traces' || route.startsWith('POST /v1/compare') || /\/report\.pdf$/.test(route) || /\/plot\.png$/.test(route) ? RATE_COST.heavy
    : RATE_COST.default;
}

/**
 * TRUST_PROXY=<n>: trust the n proxies in front of this server, so the client address is the X-Forwarded-For
 * entry n hops from here (the one the nearest proxy added), never an entry the client wrote further left.
 * Fastify's own number option trusts nothing (it cannot tell a proxy from a client that connects directly), so
 * the count is spelled out as a function, and the socket peer itself (hop 0) counts as a proxy only when its
 * address is loopback or private: a public peer that connects directly cannot choose its own client address.
 */
/**
 * What one MCP tool call costs, the same as the HTTP route that does the same work: an upload (analyze_trace with a file),
 * a comparison or a picture costs `heavy`, the cable batch `cable`, everything else `default`. POST /mcp pays `default` (or
 * `heavy` for a body over MCP_HEAVY_BYTES) before its body is read; the handler takes the rest once it knows the tool.
 */
export function mcpToolCost(body: unknown): number {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } }) : null;
  if (!b || b.method !== 'tools/call' || !b.params || typeof b.params !== 'object') return RATE_COST.default;
  const name = b.params.name;
  if (name === 'cable_summary') return RATE_COST.cable;
  if (name === 'compare_traces' || name === 'trace_plot') return RATE_COST.heavy;
  if (name === 'analyze_trace') {
    const a = b.params.arguments;
    return a && typeof a === 'object' && typeof (a as { sor_base64?: unknown }).sor_base64 === 'string' ? RATE_COST.heavy : RATE_COST.default;
  }
  return RATE_COST.default;
}
/** An MCP body larger than this pays the heavy cost before it is read, whatever it asks for. */
export const MCP_HEAVY_BYTES = 1024 * 1024;
/** The most a JSON body may carry on the two upload routes (POST /v1/traces, POST /v1/ask): the file goes as multipart or octet-stream. */
export const UPLOAD_JSON_MAX = 64 * 1024;

const trustHops = (n: number) => (address: string, hop: number) => hop < n && (hop > 0 || peerIsLocal(address));

const PUBLIC = new Set(['GET /healthz', 'HEAD /healthz', 'GET /', 'HEAD /', 'GET /favicon.svg', 'HEAD /favicon.svg', `GET ${SECURITY_TXT_PATH}`, `HEAD ${SECURITY_TXT_PATH}`, ...PUBLIC_ASSET_ROUTES]);

/** The request path as it may be logged or echoed: never the query string. */
export function safePath(url: string | undefined): string {
  return (url ?? '').split('?')[0];
}
const REQ_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;

function errBody(code: string, message: string, req: { id: string; clientRequestId?: string | null; failCode?: string | null }, issues?: Array<{ path: string; message: string }>) {
  // The usage statistics count a failed request by this code (src/db/usage.ts keeps only the service's own codes).
  req.failCode = code;
  return { error: { code, message, request_id: req.id, ...(req.clientRequestId ? { client_request_id: req.clientRequestId } : {}), ...(issues ? { issues } : {}) } };
}

function parse<T extends z.ZodTypeAny>(schema: T, v: unknown): z.infer<T> {
  return schema.parse(v ?? {});
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { config, deps } = opts;
  const page = loadPage();
  // The Legal dialog's privacy text states this server's own settings (retention, disk, AI service).
  const facts = legalFacts(config);
  const pageHtml = fillLegal(page.html, facts);
  // The version the page shows and a person agrees to: the wording's and this server's own Privacy text (src/web/legal.ts).
  const termsVersion = termsVersionOf(facts);
  const asksByKey = new Map<string, number>();
  let asksTotal = 0;
  const limiter = new RateLimiter(config.rateLimit.perMin, config.rateLimit.burst);
  // Request bodies being received at once (BODY_IN_FLIGHT, BODY_IN_FLIGHT_PER_KEY), checked before a body is read.
  const bodies = new BodyBudget({ ...config.bodies, smallBytes: UPLOAD_JSON_MAX });
  const uploadBodyLimit = config.maxUploadBytes + 64 * 1024;
  // base64 of the largest file, plus room for the JSON-RPC envelope
  const mcpBodyLimit = Math.ceil((config.maxUploadBytes * 4) / 3) + 256 * 1024;
  /**
   * What a body may count against the budget on the routes that take a file, when it sends no Content-Length: its route's
   * limit (a multipart upload: the file and its few form fields). Other routes take at most the 1 MB JSON default.
   */
  const BODY_ROUTES = new Map<string, number>([
    ['POST /v1/traces', config.maxUploadBytes + 256 * 1024],
    ['POST /v1/ask', config.maxUploadBytes + 256 * 1024],
    ['POST /mcp', mcpBodyLimit],
  ]);
  const authFails = new RateLimiter(20, 10);
  const gate = config.auth.gate ? new Gate(config.auth.gate, opts.gateFetch ? { fetchText: opts.gateFetch } : {}) : null;
  const secHeaders = securityHeaders(config);
  // The AI second opinion: advisory, opt-in (REVIEW_ENABLED), Anthropic only. Never part of /v1/ask.
  const review = reviewAvailable(config);
  const reviewStatus = { available: review.available, model: review.available ? config.ai.review.model : null };

  const logger =
    opts.logger ??
    ({
      level: config.logLevel,
      redact: {
        // Every logged headers object, whole: the request's own, and the ones a plugin logs at trace level (@fastify/multipart
        // logs busboyOptions with every request header: the key, the gate's cookie, a signed sign-in token).
        paths: ['req.headers', 'headers', '*.headers', 'busboyOptions.headers'],
        censor: '[redacted]',
      },
      ...(opts.logStream ? { stream: opts.logStream } : {}),
      serializers: {
        req(req: { method: string; url: string; id: string; headers?: Record<string, unknown> }) {
          // The id the client sent rides along as client_id (when it is a plain id), so its own logs can be matched to ours.
          const c = req.headers?.['x-request-id'];
          return { method: req.method, url: safePath(req.url), id: req.id, ...(typeof c === 'string' && REQ_ID_RE.test(c) ? { client_id: c } : {}) };
        },
        res(res: { statusCode: number }) {
          return { statusCode: res.statusCode };
        },
      },
    } as Record<string, unknown>);

  const app = Fastify({
    logger,
    trustProxy: typeof config.trustProxy === 'number' ? trustHops(config.trustProxy) : config.trustProxy,
    // Fastify's own default for both is 0 (off), which also turns off Node's 300 s limit on receiving a request.
    requestTimeout: config.http.requestTimeoutMs,
    connectionTimeout: config.http.connectionTimeoutMs,
    bodyLimit: 1024 * 1024,
    // Always the server's own id: the audit log, the response header, the error body and the log lines all carry it, so a
    // client cannot choose the id a record is filed under. What the client sent is kept apart (req.clientRequestId).
    genReqId: () => randomUUID(),
    // Shutdown has its own refusal (the onRequest hook below: JSON error, and GET /healthz keeps answering as before).
    return503OnClosing: false,
    // A URL the router cannot read (a bad percent escape, a path part over the length limit) is answered before any hook
    // runs: with the service's error body, request id and security headers, as every other answer.
    frameworkErrors: (err, req, reply) => {
      const code = (err as { code?: string }).code;
      const [status, ours, message]: [number, string, string] =
        code === 'FST_ERR_BAD_URL' ? [400, 'bad_url', 'The request path is not a valid URL (a percent escape is broken).']
        : code === 'FST_ERR_MAX_PARAM_LENGTH' ? [414, 'path_too_long', 'A part of the request path is too long.']
        : [500, 'internal_error', 'Internal error. Quote the request id when reporting it.'];
      const r = reply as unknown as FastifyReply;
      for (const [k, v] of Object.entries(secHeaders)) r.header(k, v);
      r.header('content-security-policy', JSON_CSP).header('x-request-id', req.id);
      void r.code(status).send(errBody(ours, message, { id: req.id }));
    },
  });

  // The stored traces. With a database (DATABASE_URL, the HTTP service): PostgreSQL and BLOB_DIR, the principals admitted
  // on every request, and the retention sweep (src/db/backbone.ts). Otherwise the memory store, as before.
  const backbone: Backbone | null =
    !opts.repo && config.traceStore === 'database'
      ? await openBackbone(config, deps, {
          ...(opts.db ? { db: opts.db } : {}),
          ...(opts.blobs ? { blobs: opts.blobs } : {}),
          log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m), error: (m) => app.log.error(m) },
        })
      : null;
  const repo: TraceRepo =
    opts.repo ??
    backbone?.repo ??
    new MemoryTraceRepo(
      new TraceStore({
        ttlMs: config.traceTtlMs,
        maxEntries: config.traceMax,
        maxBytes: config.traceMaxBytes,
        maxPerOwner: config.traceMaxPerKey,
        persistDir: config.persistDir,
        analyze: makeAnalyzer(deps),
        // A trace on the volume and not in memory is analyzed again in the analysis pool, never on this thread.
        analyzeAsync: deps.analyzeAsync ? (bytes, info) => deps.analyzeAsync!(bytes, info) : null,
      }),
    );
  /** The organization every principal of this deployment belongs to: ORG_SLUG with a database, else the one there is. */
  const orgId = backbone?.orgSlug ?? DEFAULT_ORG_ID;

  app.log.info({ trust_proxy: describeTrustProxy(config.trustProxy) }, 'client address from X-Forwarded-For: ' + describeTrustProxy(config.trustProxy));
  // true trusts every hop, so the client address is whatever the client puts left-most in X-Forwarded-For.
  if (config.trustProxy === true && config.environment === 'production') {
    app.log.warn('TRUST_PROXY=true reads the client address from the left-most X-Forwarded-For entry, which the client chooses, so rate limits and the failed sign-in throttle can be dodged; set TRUST_PROXY to the number of proxies in front (1 behind one load balancer) or to their address range');
  }

  // The audit log never goes through the application logger, so LOG_LEVEL cannot drop it: a file with AUDIT_LOG, else
  // standard output as JSON lines marked "log":"audit". A failed write is reported on the error log and counted.
  const audit =
    opts.auditSink ??
    openAudit(config.auditLog, {
      ...(opts.auditIo ? { io: opts.auditIo } : {}),
      required: config.auditRequired,
      // Default: file descriptor 1, written synchronously (a closed pipe is then an error the sink catches). With `logger: false` (tests): nowhere.
      ...(opts.auditStream !== undefined ? { stdout: opts.auditStream } : opts.logger === false ? { stdout: null } : opts.logStream ? { stdout: opts.logStream } : {}),
      onError: (i) => app.log.error({ audit_error: { message: i.message, code: i.code }, consecutive_failures: i.consecutive, failed_writes: i.failed }, 'audit write failed: the record went to standard output; the next write tries again'),
    });
  app.log.info(auditNotice(config));
  /** The usage statistics queue (src/db/usage.ts): with a database only. */
  const usage = backbone?.usage ?? null;
  /** Add to this request's usage event (written once, when the response has gone: the onResponse hook). */
  const noteUsage = (req: FastifyRequest, n: UsageNote) => {
    if (usage) req.usage = { ...req.usage, ...n };
  };
  /** A trace's wavelength and pulse width for its usage event (snapped to the standard values by src/db/usage.ts). */
  const traceDims = (t: StoredTrace): UsageNote => ({ wavelengthNm: t.trace.meta.wavelengthNm, pulseNs: t.trace.meta.pulseNs });
  const auditFor = (req: FastifyRequest) => (e: AuditEvent) => {
    // The usage event takes the action and the plain words of the audit record: how it ended, deterministic or model.
    if (usage && USAGE_FROM_AUDIT.has(e.action)) {
      noteUsage(req, {
        action: e.action as UsageAction,
        ...(typeof e.ok === 'boolean' ? { ok: e.ok } : {}),
        ...(typeof e.status === 'string' ? { status: e.status } : {}),
        ...(e.source ? { source: e.source } : {}),
        ...(typeof e.fallback === 'boolean' ? { fallback: e.fallback } : {}),
      });
    }
    try {
      audit.write({
        key_id: req.keyId,
        ...(req.user?.email ? { user: req.user.email } : {}),
        ...(req.clientRequestId ? { client_request_id: req.clientRequestId } : {}),
        ...(WRITE_ACTIONS.has(e.action) && req.ip ? { ip: req.ip } : {}),
        ...e,
        request_id: req.id,
      });
    } catch {
      // The sink does not throw; this is the last guard: a completed action is never turned into an error by its audit record.
    }
  };
  // Refusals (401, 403, cross-site, 429, ...) are audited with the client's address, bounded so the log cannot be flooded:
  // one record per address and reason a minute, 20 a minute in all, and once a window one summary record that names the
  // busiest (address, reason) pairs among the ones left out, so a flood cannot hide who sent it.
  const refusals = new RefusalBound();
  const writeSummary = (force: boolean) => {
    const sum = refusals.takeSummary(force);
    if (!sum) return;
    try {
      audit.write({ action: 'refused', status: 'summary', suppressed: sum.total, left_out: sum.top.map((t) => ({ ip: t.ip, status: t.status, count: t.count })) });
    } catch {
      /* never fails the caller */
    }
  };
  let summaryTimer: NodeJS.Timeout | null = null;
  const auditRefusal = (req: FastifyRequest, status: number, code: string) => {
    const ip = req.ip || 'unknown';
    writeSummary(false); // the summary of the window that has just ended, if any
    const admitted = refusals.admit(`${ip}|${code}`);
    // Counted in the statistics under the same bound as the audit log (one per address and reason a minute): a flood of
    // refused requests, which needs no key, cannot fill usage_events faster than the retention sweep empties it (review
    // finding, 2026-12-15). The audit summary says how many were left out.
    noteUsage(req, admitted ? { action: 'refused', ok: false, status: code } : { skip: true });
    if (!admitted) {
      // Left out: make sure the summary is written when the window ends, even if no refusal follows.
      summaryTimer ??= setTimeout(() => {
        summaryTimer = null;
        writeSummary(true);
      }, 61_000).unref();
      return;
    }
    const route = req.routeOptions?.url;
    try {
      audit.write({
        action: 'refused',
        ...(req.keyId ? { key_id: req.keyId } : {}),
        ...(req.user?.email ? { user: req.user.email } : {}),
        request_id: req.id,
        ...(req.clientRequestId ? { client_request_id: req.clientRequestId } : {}),
        ip,
        ...(route ? { route: `${req.method} ${route}` } : {}),
        http_status: status,
        status: code,
      });
    } catch {
      /* never fails the refusal */
    }
  };

  // ── shutdown: stop taking requests, and abort open asks and reviews on demand (see src/http/shutdown.ts) ──
  let draining = false;
  /** requests that have reached the onRequest hook and not finished: a connection with half a request is not one */
  let active = 0;
  const openAsks = new Set<AbortController>();
  app.decorate('lifecycle', {
    beginDrain: () => {
      draining = true;
    },
    isDraining: () => draining,
    abortRunning: () => {
      let n = 0;
      for (const ac of openAsks) {
        if (!ac.signal.aborted) {
          ac.abort(SHUTDOWN_REASON);
          n++;
        }
      }
      return n;
    },
    running: () => openAsks.size,
    activeRequests: () => active,
    reopenAudit: () => audit.reopen(),
    auditStats: () => audit.stats(),
    sweepRetention: () => (backbone ? backbone.sweeper.runOnce() : Promise.resolve(null)),
    bodiesHeld: () => bodies.held(),
    flushUsage: () => (usage ? usage.flush() : Promise.resolve()),
  } satisfies Lifecycle);
  /** Whose traces a request reaches: its key's, its signed-in account's, or the no-key modes' one owner. */
  const principalOf = (req: FastifyRequest): Principal => {
    // Set by the request pipeline for every path that needs a credential; the public paths never read traces.
    if (!req.principal) throw new Error('no principal on an authenticated route');
    return req.principal;
  };
  // ── readiness (GET /healthz?ready=1): not while starting (until the server listens; buildApp has opened the database and
  // checked its migrations before that), not while draining (from the moment shutdown begins), and not while a configured
  // database cannot be reached (asked at most once per READY_DB_CACHE_MS, one SELECT at a time, bounded) ──
  let listening = false;
  app.addHook('onListen', async () => {
    listening = true;
  });
  type DbReading = { at: number; ok: boolean; why: string };
  let dbReading: DbReading | null = null;
  let dbPing: Promise<void> | null = null;
  const databaseAnswers = async (db: Backbone): Promise<DbReading> => {
    if (dbReading && Date.now() - dbReading.at < READY_DB_CACHE_MS) return dbReading;
    // One SELECT at a time: a check that is still waiting on the database is waited on again, never doubled.
    dbPing ??= db
      .ping()
      .then(
        () => void (dbReading = { at: Date.now(), ok: true, why: '' }),
        (err: unknown) => void (dbReading = { at: Date.now(), ok: false, why: `database error (SQLSTATE ${toDbError(err).code})` }),
      )
      .finally(() => {
        dbPing = null;
      });
    let timer: NodeJS.Timeout | undefined;
    const answered = await Promise.race([dbPing.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), READY_DB_TIMEOUT_MS)))]);
    clearTimeout(timer);
    if (!answered) dbReading = { at: Date.now(), ok: false, why: `the database did not answer within ${READY_DB_TIMEOUT_MS} ms` };
    return dbReading!;
  };
  type Readiness = { ready: true } | { ready: false; reason: 'starting' | 'draining' | 'database'; why?: string };
  const readiness = async (): Promise<Readiness> => {
    if (draining) return { ready: false, reason: 'draining' };
    if (!listening) return { ready: false, reason: 'starting' };
    if (backbone) {
      const d = await databaseAnswers(backbone);
      if (!d.ok) return { ready: false, reason: 'database', why: d.why };
    }
    // Shutdown may have begun while the database was asked.
    return draining ? { ready: false, reason: 'draining' } : { ready: true };
  };
  /** Why the service is not ready goes to the log (once per change), never to the caller. */
  let saidReadiness = '';
  const logReadiness = (r: Readiness) => {
    const said = r.ready ? 'ready' : `${r.reason}:${r.why ?? ''}`;
    if (said === saidReadiness) return;
    saidReadiness = said;
    if (r.ready) app.log.info({ ready: true }, 'readiness: ready');
    else if (r.reason === 'database') app.log.warn({ ready: false, reason: r.reason }, `readiness: not ready: ${r.why}`);
    else app.log.info({ ready: false, reason: r.reason }, `readiness: not ready: ${r.reason === 'starting' ? 'still starting' : 'shutting down'}`);
  };

  // Every request's abort signal: it aborts when the client closes the connection before the answer is written, so the
  // measurements its tools queued and have not started leave the queue (src/tools/measure-pool.ts)
  const clientGone = new WeakMap<FastifyRequest, AbortSignal>();
  const ctxFor = (req: FastifyRequest): ServiceCtx => {
    const signal = clientGone.get(req);
    return { config, repo, deps, principal: principalOf(req), audit: auditFor(req), ...(signal ? { signal } : {}) };
  };

  await app.register(multipart, {
    limits: { fileSize: config.maxUploadBytes, files: 1, fields: 8, fieldSize: 16 * 1024, parts: 12, headerPairs: 200 },
  });
  // The server's 1 MB default, as for JSON: only the routes that take a file (POST /v1/traces) carry a larger limit of their own.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.addHook('onClose', async () => {
    // The sweeper stops (a running sweep ends first), then the cache, then the pool this app opened.
    if (backbone) await backbone.close();
    else await repo.close();
    if (summaryTimer) clearTimeout(summaryTimer);
    writeSummary(true);
    audit.close();
  });
  app.decorateRequest('clientRequestId', null);
  app.decorateRequest('principal', null);
  app.decorateRequest('rate', null);
  app.decorateRequest('bodyHold', null);
  app.decorateRequest('principalId', null);
  app.decorateRequest('usage', null);
  app.decorateRequest('failCode', null);

  // The usage statistics (with a database): one event per counted request, written to the queue once its response has gone,
  // with how long it took. Never slows or fails the request (the queue fails open).
  if (usage) {
    app.addHook('onResponse', async (req, reply) => {
      const n = req.usage;
      if (n?.skip) return;
      const route = req.routeOptions?.url;
      const action = n?.action ?? (route ? USAGE_ROUTES.get(`${req.method} ${route}`) : undefined);
      if (!action) return;
      const ok = action !== 'refused' && n?.ok !== false && reply.statusCode < 400;
      usage.record({
        action,
        surface: route === '/mcp' ? 'mcp' : 'rest',
        ok,
        status: ok ? (n?.status ?? null) : (n?.status ?? req.failCode ?? 'other'),
        source: n?.source ?? null,
        fallback: n?.fallback ?? null,
        outcome: ok ? (n?.outcome ?? null) : null,
        wavelengthNm: n?.wavelengthNm ?? null,
        pulseNs: n?.pulseNs ?? null,
        aiModel: n?.aiModel ?? null,
        durationMs: reply.elapsedTime,
        principalId: req.principalId,
      });
    });
  }

  // ── request pipeline: ids, host check, CORS, auth, rate limit ──
  app.addHook('onRequest', async (req, reply) => {
    // The terms version on every answer: the page compares it with the version it shows and asks again when they differ
    // (no extra request; /v1/status carries it too)
    reply.header('x-terms-version', termsVersion);
    const gone = new AbortController();
    clientGone.set(req, gone.signal);
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) gone.abort();
    });
    reply.header('x-request-id', req.id);
    req.user = null;
    req.principal = null;
    req.rate = null;
    req.bodyHold = null;
    req.principalId = null;
    req.usage = null;
    req.failCode = null;
    req.via = 'public';
    const sent = req.headers['x-request-id'];
    req.clientRequestId = typeof sent === 'string' && REQ_ID_RE.test(sent) ? sent : null;
    // The id the client sent is echoed apart from ours, so it can still match its own logs.
    if (req.clientRequestId) reply.header('x-client-request-id', req.clientRequestId);
    // Counted from here to the end of the response (even a refusal), so shutdown knows when nothing is left to wait for.
    active++;
    reply.raw.once('close', () => {
      active--;
    });
    // Shutting down: nothing new is started. A request that is already running is not affected. GET /healthz keeps its answer.
    if (draining && !(safePath(req.url) === '/healthz' && (req.method === 'GET' || req.method === 'HEAD'))) {
      reply.header('retry-after', '5').header('connection', 'close');
      return reply.code(503).send(errBody('shutting_down', 'The service is shutting down. Send the request again in a few seconds; another instance will take it.', req));
    }
    const mode = config.auth.mode;
    // Every refusal below is audited (bounded: see RefusalBound) before it is sent.
    const refuse = (status: number, code: string, message: string) => {
      auditRefusal(req, status, code);
      return reply.code(status).send(errBody(code, message, req));
    };
    if (mode === 'local' && !peerIsLocal(req.socket?.remoteAddress)) {
      return refuse(403, 'not_local', 'AUTH_MODE=local only serves this machine. Publish the port on 127.0.0.1 only, or use AUTH_MODE=proxy or apikey.');
    }
    if (mode === 'lan' && !peerIsLocal(req.socket?.remoteAddress)) {
      return refuse(403, 'not_lan', 'This server only serves devices on its home network.');
    }
    if (!hostAllowed(config, req.headers.host)) {
      const where = mode === 'lan' ? `This server only answers at ${config.auth.lanHosts.map((h) => `http://${h}`).join(' or ')}.` : 'Without an API key this server only answers to localhost (open http://127.0.0.1:<port>).';
      return refuse(421, 'host_not_allowed', where);
    }
    const cors = corsHeaders(config, req.headers.origin);
    if (cors) for (const [k, v] of Object.entries(cors)) reply.header(k, v);
    if (req.method === 'OPTIONS') {
      return reply.code(cors ? 204 : 403).send();
    }
    const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
    if (PUBLIC.has(route)) {
      req.keyId = 'public';
      req.scopes = [];
      return;
    }
    const ip = req.ip || 'unknown';
    // What the address is limited by (an IPv6 address by its /64, src/http/security.ts addressKey); the audit keeps the address.
    const ipKey = 'ip:' + addressKey(ip);
    const fail = (status: 401 | 403 | 503, code: string, message: string) => {
      if (status === 401) {
        const t = authFails.take(ipKey);
        if (!t.ok) {
          reply.header('retry-after', String(t.retryAfterS));
          return refuse(429, 'rate_limited', 'Too many failed authentication attempts. Try again later.');
        }
        if (code === 'unauthorized') reply.header('www-authenticate', 'Bearer realm="backscatter"');
      }
      if (status === 503) reply.header('retry-after', '5');
      return refuse(status, code, message);
    };
    let auth: { keyId: string; scopes: Scope[] };
    let principal: Principal;
    /** What the database records about the principal (display only; nothing is decided from it). */
    let seen: AdmitInfo;
    if (mode === 'proxy') {
      // An API key (scripts, MCP clients) if one is presented; otherwise the gate's signed token.
      const k = presentedKey(req.headers);
      if (k && !looksLikeJwt(k)) {
        const a = verifyApiKey(config, k);
        if (!a.ok) return fail(401, 'unauthorized', 'Invalid API key.');
        auth = a;
        req.via = 'key';
        principal = principalFor(a.keyId, { kind: 'key', orgId });
        seen = keySeen(a.scopes);
      } else {
        const g = await gate!.verify(req.headers, ip);
        if (!g.ok) {
          req.log.warn({ reason: g.reason, present: g.present }, 'gate sign-in rejected');
          if (g.status === 503) return fail(503, 'auth_unavailable', 'Sign-in cannot be checked right now. Try again shortly.');
          if (g.status === 403) return fail(403, 'account_not_allowed', 'This account is signed in but not allowed to use this service. Ask the administrator to add it.');
          return fail(401, 'signin_required', g.present ? `Your sign-in could not be verified (${g.reason}). Reload the page to sign in again.` : 'Not signed in. Open this service through its sign-in page.');
        }
        // The role is worked out on every request from the signed token (src/roles.ts): a member by default, an admin
        // only when AUTH_ADMINS or AUTH_ADMIN_ROLE names them.
        const { role, source } = roleAndSource(personIdentity(g.user), config.auth.gate!.roles);
        auth = { keyId: g.user.id, scopes: scopesForRole(role, config.auth.gate!.scopes) };
        req.user = { email: g.user.email, name: g.user.name };
        req.via = 'gate';
        // Keyed by the signed issuer and subject, never by the email (src/principal.ts).
        principal = personPrincipal(g.user, { role, orgId });
        seen = { email: g.user.email, name: g.user.name, role, roleSource: source };
      }
    } else {
      const a = verifyApiKey(config, presentedKey(req.headers));
      if (!a.ok) return fail(401, 'unauthorized', 'Missing or invalid API key. Send Authorization: Bearer <key> or X-API-Key.');
      auth = a;
      req.via = mode === 'apikey' ? 'key' : 'none';
      principal = principalFor(a.keyId, { kind: req.via === 'key' ? 'key' : 'local', orgId });
      seen = req.via === 'key' ? keySeen(a.scopes) : { email: null, name: null, role: 'member', roleSource: 'default' };
    }
    // The browser sends these credentials by itself (no key, or the gate's cookie): refuse other sites' pages.
    if ((req.via === 'gate' || req.via === 'none') && crossSiteWrite(config, req.method, req.headers)) {
      return refuse(403, 'cross_site', 'Requests from another site are refused.');
    }
    req.keyId = auth.keyId;
    req.scopes = auth.scopes;
    req.principal = principal;
    // Scope and cost follow the route the router matched, not the raw URL: the router decodes the path
    // (/v1/%74races is /v1/traces). A request that matches no route has no handler; it keeps its raw path.
    const matched = req.routeOptions?.url ?? (req.url ?? '').split('?')[0];
    const need = scopeFor(req.method, matched);
    // /v1/ask with a file stores it, as an upload does: it needs locate as well as ask (decided from the Content-Type,
    // before the body is read).
    const needs = req.method === 'POST' && matched === '/v1/ask' && String(req.headers['content-type'] ?? '').toLowerCase().startsWith('multipart/') ? [need, 'locate' as const] : [need];
    const missing = needs.find((s) => !auth.scopes.includes(s));
    if (missing) {
      if (missing !== need) reply.header('connection', 'close');
      return refuse(403, 'forbidden', req.via === 'gate' ? `Your account is not allowed to do this here (it needs the "${missing}" permission). Ask the administrator.` : `This API key does not have the "${missing}" scope.`);
    }
    // A page that agreed to other terms than this server's: its writes are refused before anything is done (a model call,
    // an upload, a label), so a tab opened before the terms changed (an AI service turned on, another retention) cannot
    // send data under the old ones before it shows the new terms; the 409 carries the current X-Terms-Version, which makes
    // the page ask again. Only when the request says which version it agreed to (X-Terms-Version, which the page sends);
    // a client that does not send it is not affected. Reads stay open. POST /v1/terms/accept checks its own body.
    const agreed = req.headers['x-terms-version'];
    if (agreed !== undefined && agreed !== termsVersion && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && matched !== '/v1/terms/accept') {
      return refuse(409, 'terms_outdated', `This page agreed to other terms than the current ones (version ${termsVersion}). Reload the page, read the current terms and agree again.`);
    }
    // The audit file has been unwritable for a sustained period: what must be audited is refused until it can be written.
    if (AUDITED_ROUTE.test(`${req.method} ${matched}`) && audit.refusing()) {
      reply.header('retry-after', '5');
      return refuse(503, 'audit_unavailable', 'The audit log cannot be written right now, so this action is refused. Try again shortly.');
    }
    const routeKey = `${req.method} ${matched}`;
    const rawLength = req.headers['content-length'];
    const length = typeof rawLength === 'string' && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    // POST /mcp: the default cost now, or the heavy one for a large (or unannounced) body; the handler takes the rest of
    // what its tool costs once the body says which tool it is (mcpToolCost).
    const cost = routeKey === 'POST /mcp' ? (length !== null && length <= MCP_HEAVY_BYTES ? RATE_COST.default : RATE_COST.heavy) : costFor(req.method, matched);
    const rateKey = req.via === 'none' ? ipKey : auth.keyId;
    const rl = limiter.take(rateKey, cost);
    if (!rl.ok) {
      reply.header('retry-after', String(rl.retryAfterS));
      return refuse(429, 'rate_limited', `Rate limit exceeded (${config.rateLimit.perMin} requests per minute). Retry after ${rl.retryAfterS} s.`);
    }
    req.rate = { key: rateKey, paid: cost };
    // With a database: the principal's row, recorded on first sight (PEOPLE_MAX caps new people), and its status read on
    // every request, so an account an administrator turned off is refused at once, whatever token or key it carries.
    // After the rate limit, so a flood cannot turn into database reads. A database error answers 503 (the error handler).
    if (backbone) {
      const adm = await backbone.directory.admit(principal, seen);
      if (!adm.ok) return refuse(adm.status, adm.code, adm.message);
      req.principalId = adm.id;
    }
    // Every request with a body: the body is counted against what may be held at once, per key and in all, before any of
    // it is read (its Content-Length, at most what its route takes; without one, what its route takes: a file route's limit,
    // else the JSON cap or the 1 MB default). Refused, the connection is closed so the rest of the body is not sent. Bodies
    // of at most UPLOAD_JSON_MAX pass a spent total, never their key's own budget, so one key holds at most
    // BODY_IN_FLIGHT_PER_KEY uploads' worth of bodies on every route together.
    const hasBody = (length !== null && length > 0) || req.headers['transfer-encoding'] !== undefined;
    if (hasBody) {
      const routeCap = BODY_ROUTES.get(routeKey);
      // On the two upload routes only a file (multipart, or octet-stream to POST /v1/traces) may be large; anything else
      // there is capped at UPLOAD_JSON_MAX (jsonCapped), so that is all it counts for, with or without Content-Length.
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      const file = routeKey === 'POST /mcp' || ct.startsWith('multipart/') || (routeKey === 'POST /v1/traces' && ct.startsWith('application/octet-stream'));
      const bodyCap = routeCap === undefined ? (req.routeOptions?.bodyLimit ?? 1024 * 1024) : file ? routeCap : UPLOAD_JSON_MAX;
      // POST /mcp without Content-Length: the JSON cap first, more as the body arrives (mcpGrowing), so a small chunked call
      // does not reserve the whole base64 file limit; a call that carries a file reserves it as it comes.
      const mcpChunked = routeKey === 'POST /mcp' && length === null;
      const first = mcpChunked ? UPLOAD_JSON_MAX : length === null ? bodyCap : Math.min(length, bodyCap);
      const held = bodies.take(rateKey, first);
      if (!held.ok) {
        reply.header('retry-after', '5').header('connection', 'close');
        return held.why === 'key'
          ? refuse(429, 'too_many_uploads', `This key is already sending as much as it may at once (${config.bodies.perKeyBytes / (1024 * 1024)} MB of uploads and other request bodies). Wait for them to finish, then send this one.`)
          : refuse(503, 'uploads_busy', 'The server is receiving as many uploads as it can hold right now. Retry in a few seconds.');
      }
      // The hook awaited before this point (the gate's key fetch, the database admit): a client that closed meanwhile has
      // already had its 'close', so its share is given back at once instead of waiting for an event that will not come.
      if (reply.raw.destroyed || req.raw.destroyed || req.raw.socket?.destroyed) {
        held.release();
        return;
      }
      reply.raw.once('close', held.release);
      if (mcpChunked) req.bodyHold = { reserved: first, grow: held.grow };
      watchProgress(req, reply, held.release);
    }
  });

  /**
   * A counted body must keep arriving. It is dropped when its connection delivers less than BODY_MIN_KB_PER_S (16 KB a
   * second by default) on average over the last BODY_STALL_MS (30 s), or nothing at all over it when that floor is 0. So
   * neither a declared but unsent body nor one that trickles in (a byte every few seconds) can hold its share of the budget
   * until REQUEST_TIMEOUT_MS. Dropped: 408 body_stalled with Connection: close when nothing has been answered yet, with the
   * headers every other answer carries (request id, terms version, CORS for an allowed origin, the security headers),
   * audited as a refusal; then the connection is closed and its share given back. The first judgement comes one window
   * after the body was counted; once the body has all arrived, or an answer has been sent, the watch ends. (An injected
   * request has no socket to watch.)
   */
  function watchProgress(req: FastifyRequest, reply: FastifyReply, release: () => void): void {
    const sock = req.raw.socket as (typeof req.raw.socket & { bytesRead?: number }) | undefined;
    if (!sock || typeof sock.bytesRead !== 'number') return;
    const windowMs = config.bodies.stallMs;
    const floor = config.bodies.minBytesPerS;
    const tickMs = Math.min(5000, Math.max(100, Math.floor(windowMs / 4)));
    // Readings of the connection's byte count, oldest first: the newest one at least a window old, and every one after it.
    const seen: Array<{ at: number; read: number }> = [{ at: Date.now(), read: sock.bytesRead }];
    let lastTick = Date.now();
    const timer = setInterval(() => {
      if (req.raw.complete || sock.destroyed) {
        clearInterval(timer);
        return;
      }
      const now = Date.now();
      const late = now - lastTick > 2 * tickMs;
      lastTick = now;
      seen.push({ at: now, read: sock.bytesRead });
      while (seen.length > 1 && now - seen[1].at >= windowMs) seen.shift();
      // A tick that comes late (the event loop was busy) only records: the socket has not been read since it was free, so
      // what the client sent meanwhile is not counted yet. The next tick judges.
      if (late) return;
      const spanMs = now - seen[0].at;
      if (spanMs < windowMs) return;
      const got = sock.bytesRead - seen[0].read;
      const need = Math.max(1, Math.ceil((floor * spanMs) / 1000));
      if (got >= need) return;
      clearInterval(timer);
      release();
      req.log.info({ window_ms: spanMs, received_bytes: got, needed_bytes: need }, got === 0 ? 'request body stalled: dropped' : 'request body too slow: dropped');
      const res = reply.raw;
      if (res.headersSent) {
        sock.destroy();
        return;
      }
      auditRefusal(req, 408, 'body_stalled');
      const secs = Math.round(spanMs / 1000);
      const message =
        got === 0
          ? `The request body stopped arriving (nothing for ${secs} s), so the request was dropped. Send it again.`
          : `The request body arrived too slowly (${Math.round(got / 1024)} KB in ${secs} s, under the ${floor / 1024} KB a second this server needs), so the request was dropped. Send it again, on a better connection if you can.`;
      const body = JSON.stringify(errBody('body_stalled', message, req));
      // What the request pipeline already put on the answer (x-request-id, x-terms-version, x-client-request-id, CORS),
      // then what onSend adds to every answer, as an error sent through Fastify would carry.
      const headers: Record<string, string | number | string[]> = {};
      for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) headers[k] = v;
      res.writeHead(408, { ...headers, ...secHeaders, 'content-security-policy': JSON_CSP, 'x-request-id': req.id, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' });
      res.end(body, () => sock.destroy());
    }, tickMs);
    timer.unref();
    reply.raw.once('close', () => clearInterval(timer));
  }

  // Feet or meters for the words and files the server writes: ?units=ft|m, or "units" in a JSON body, else
  // DEFAULT_UNITS. Everything the handler does runs inside it (src/units.ts). Anything else is a 400.
  app.addHook('preHandler', (req, _reply, done) => {
    const body = req.body as Record<string, unknown> | null | undefined;
    const raw = (req.query as Record<string, unknown> | undefined)?.units ?? (body && typeof body === 'object' && !Array.isArray(body) && !Buffer.isBuffer(body) ? body.units : undefined);
    const asked = raw === undefined ? null : parseUnits(raw);
    if (raw !== undefined && !asked) return done(new ServiceError(400, 'invalid_units', badUnitsMessage(raw)));
    withUnits(asked ?? config.defaultUnits, () => done());
  });

  app.addHook('onSend', async (req, reply, payload) => {
    // Shutting down: the connection ends with this response, so closing the server does not wait on an idle keep-alive socket.
    if (draining && !reply.hasHeader('connection')) reply.header('connection', 'close');
    for (const [k, v] of Object.entries(secHeaders)) if (!reply.hasHeader(k)) reply.header(k, v);
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', JSON_CSP);
    return payload;
  });

  // ── errors ──
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string; validation?: unknown }, req, reply) => {
    // The database cannot answer (down, a timeout, a lock wait ended): never a fallback to memory. Logged by SQLSTATE only.
    if (err instanceof DbError) {
      req.log.error({ sqlstate: err.code }, 'database error');
      reply.header('retry-after', '5');
      return reply.code(503).send(errBody('store_unavailable', 'The trace store cannot be reached right now. Try again shortly.', req));
    }
    if (err instanceof ServiceError) {
      if (err.logFields) req.log.warn({ code: err.code, ...err.logFields }, 'request failed');
      // Every 429 and 503 says when to come back (the page and scripts pause for it): the error's own wait when it has one
      // (the measurement work budget, src/tools/measure-pool.ts), else 5 s.
      const wait = (err as ServiceError & { retryAfterS?: unknown }).retryAfterS;
      if ((err.status === 429 || err.status === 503) && !reply.hasHeader('retry-after')) reply.header('retry-after', typeof wait === 'number' && Number.isFinite(wait) && wait >= 1 ? String(Math.ceil(wait)) : '5');
      return reply.code(err.status).send(errBody(err.code, err.message, req));
    }
    // A disk that is full (or a disk quota reached) under a file the service writes: 507, not an internal error. The trace
    // store says so itself (src/db/pg-trace-repo.ts); this catches any other write that meets it.
    if (isStorageFull(err)) {
      req.log.error({ code: err.code }, 'storage full');
      return reply.code(507).send(errBody('storage_full', 'The server has no room left to keep trace files. Try again later; if it goes on, tell the people who run this service.', req));
    }
    if (err instanceof ZodError) {
      const issues = err.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message }));
      return reply.code(400).send(errBody('invalid_request', 'The request is not valid: ' + issues.map((i) => `${i.path || 'body'}: ${i.message}`).join('; '), req, issues));
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (err.code === 'FST_FILES_LIMIT') return reply.code(400).send(errBody('too_many_files', 'Send one file per request.', req));
    if (err.code === 'FST_PARTS_LIMIT' || err.code === 'FST_FIELDS_LIMIT') return reply.code(400).send(errBody('too_many_parts', 'Too many form fields in the upload.', req));
    if (err.code === 'FST_PROTO_VIOLATION' || err.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') return reply.code(400).send(errBody('bad_multipart', 'The multipart body is malformed.', req));
    if (status === 413 || err.code === 'FST_REQ_FILE_TOO_LARGE' || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      // A route that takes a file says the file's limit; any other says its own (the 1 MB default).
      const limit = req.routeOptions?.bodyLimit ?? 1024 * 1024;
      const words = err.code === 'FST_REQ_FILE_TOO_LARGE' || limit >= config.maxUploadBytes ? `The file is over the ${config.maxUploadMb} MB limit.` : `The request body is over the ${limit >= 1024 * 1024 ? `${Math.round(limit / (1024 * 1024))} MB` : `${Math.round(limit / 1024)} KB`} limit for this request.`;
      return reply.code(413).send(errBody('payload_too_large', words, req));
    }
    if (status === 415) return reply.code(415).send(errBody('unsupported_media_type', 'Unsupported Content-Type.', req));
    if (status >= 400 && status < 500) {
      const code = err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err.name === 'SyntaxError' ? 'invalid_json' : 'bad_request';
      return reply.code(status).send(errBody(code, cleanText(err.message, 200) || 'Bad request.', req));
    }
    req.log.error({ err: { name: err.name, message: cleanText(err.message, 300), stack: err.stack } }, 'unhandled error');
    return reply.code(500).send(errBody('internal_error', 'Internal error. Quote the request id when reporting it.', req));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errBody('not_found', `No route ${req.method} ${cleanText(safePath(req.url), 100)}.`, req));
  });

  // ── public ──
  // Liveness (no query: 200 { ok: true } while the process can answer, draining or not) and readiness (?ready=1: 200
  // { ready: true }, or 503 { ready: false }) on one public path, so the set of paths that answer without a credential is
  // unchanged. The readiness body is fixed: the reason is logged, never sent.
  app.get('/healthz', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    // Any other value of `ready` is a 400, so a mistyped probe cannot pass as the liveness check.
    if (parse(HealthzQuery, req.query).ready === undefined) return { ok: true };
    const r = await readiness();
    logReadiness(r);
    if (r.ready) return { ready: true };
    reply.header('retry-after', '5');
    return reply.code(503).send({ ready: false });
  });

  app.get('/', async (_req, reply) => {
    reply.header('content-security-policy', page.csp);
    // no-transform: a proxy in front (Cloudflare's Email Address Obfuscation or Rocket Loader) must not rewrite the page,
    // or the script it adds is blocked by the hash-only CSP and the Legal dialog's address shows as "[email protected]"
    reply.header('cache-control', 'no-store, no-transform');
    return reply.type('text/html; charset=utf-8').send(pageHtml);
  });
  registerAssets(app);
  app.get('/favicon.svg', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=86400');
    return reply.type('image/svg+xml').send(page.favicon);
  });
  // RFC 9116: where to report a security problem. Public by design (non-negotiable 6).
  const secTxt = securityTxt(config);
  if (securityTxtNeedsRenewal()) app.log.warn({ expires: SECURITY_TXT_EXPIRES }, 'security.txt Expires is under 30 days away or past: move SECURITY_TXT_EXPIRES forward');
  app.get(SECURITY_TXT_PATH, async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=86400');
    return reply.type('text/plain; charset=utf-8').send(secTxt);
  });

  // ── status / docs ──
  app.get('/v1/status', async (req) => {
    const s = await repo.stats();
    const held = await repo.heldBy(principalOf(req));
    return {
      service: 'backscatter-api',
      version: config.version,
      environment: config.environment,
      // the terms version the page shows and the server accepts (src/web/legal.ts termsVersionOf): an open tab compares it
      terms_version: termsVersion,
      auth: { mode: config.auth.mode, via: req.via, key_id: req.keyId, scopes: req.scopes, user: req.user?.email ?? null, name: req.user?.name ?? null, gate: config.auth.gate?.preset ?? null },
      ai: { provider: config.ai.provider, model: config.ai.provider === 'off' ? null : config.ai.model, api: agentApi(config), max_steps: config.ai.maxSteps, review: reviewStatus },
      store: { entries: s.entries, held, persist: backbone ? 'database' : s.persist ? 'disk' : 'memory', ttl_min: Math.round(s.ttlMs / 60000) },
      // With a database only: the byte quota (TRACE_BYTES_PER_PERSON), or null when it is off. Without one the field is absent.
      limits: { max_upload_mb: config.maxUploadMb, trace_max_per_key: config.traceMaxPerKey, rate_limit_per_min: config.rateLimit.perMin, ...(backbone && config.database ? { trace_bytes_per_person: config.database.bytesPerPerson || null } : {}) },
      // file_root: whether MCP analyze_trace offers file_path on this transport. It is offered only over stdio (with
      // MCP_FILE_ROOT), never over HTTP, so here it is always false, whatever MCP_FILE_ROOT says.
      mcp: { http: '/mcp', file_root: false },
      // With a database: the usage statistics queue (per_person: STATS_PER_PERSON; dropped: events lost to a full queue or a
      // failed write since start). Null without one: then nothing is counted.
      stats: usage ? usage.stats() : null,
      config: redactedConfig(config),
    };
  });

  // ── administrators: everything under /v1/admin needs the admin scope (scopeFor), and a database ──
  /** The admin routes read the database: without one there are no statistics and no people to show. */
  const needDb = (): Backbone => {
    if (!backbone || !config.database) throw new ServiceError(409, 'database_required', 'This needs a database (DATABASE_URL): without one the service keeps no usage statistics and no list of people.');
    return backbone;
  };
  // Counts per day, week or month from the daily rollup: fixed words and numbers only (src/db/usage.ts).
  app.get('/v1/admin/stats/usage', async (req) => {
    const b = needDb();
    const q = parse(UsageStatsQuery, req.query);
    if (q.by === 'person' && !b.usage.perPerson) {
      throw new ServiceError(409, 'per_person_stats_off', 'Usage statistics are kept for the organization only on this server (STATS_PER_PERSON=false), so they cannot be split by person.');
    }
    const w = usageWindow(q.from, q.to, config.database!.statsDailyDays);
    if ('error' in w) throw new ServiceError(400, 'invalid_request', w.error);
    const rows = await usageCounts(b.db, b.orgId, { ...w, group: q.group, by: q.by });
    return { from: w.from, to: w.to, group: q.group, by: q.by, rows };
  });
  // The people list and account changes (src/db/people.ts). Each is audited, a refused change too, by the account's id.
  const personIdOf = (req: FastifyRequest): string => {
    const r = PersonParam.safeParse(req.params);
    if (!r.success) throw new ServiceError(400, 'invalid_person_id', 'An account id is the lower-case UUID GET /v1/admin/people shows.');
    return r.data.personId;
  };
  /** An administrator does not turn off or erase their own account here: another administrator can, so one always remains. */
  const notSelf = (req: FastifyRequest, id: string) => {
    if (req.principalId === id) throw new ServiceError(409, 'cannot_change_self', 'You cannot turn off or erase your own account. Another administrator can.');
  };
  app.get('/v1/admin/people', async (req) => {
    const b = needDb();
    const q = parse(PeopleQuery, req.query);
    const r = await listPeople(b.db, b.orgId, { limit: q.limit, ...(q.status ? { status: q.status } : {}) });
    auditFor(req)({ action: 'people_list', count: r.people.length });
    return { people: r.people, count: r.people.length, totals: r.totals };
  });
  app.patch('/v1/admin/people/:personId', async (req) => {
    const b = needDb();
    const id = personIdOf(req);
    const body = parse(PersonStatusBody, req.body);
    try {
      notSelf(req, id);
      const r = await setPersonStatus(b.db, b.orgId, id, body.status);
      if (!r.ok) throw new ServiceError(r.status, r.code, r.message);
      auditFor(req)({ action: 'person_status', person_id: id, account: body.status, ok: true, ...(r.changed ? {} : { status: 'unchanged' }) });
      return { person: r.person };
    } catch (err) {
      auditFor(req)({ action: 'person_status', person_id: id, account: body.status, ok: false, status: failedAs(err) });
      throw err;
    }
  });
  app.post('/v1/admin/people/:personId/erase', async (req) => {
    const b = needDb();
    const id = personIdOf(req);
    try {
      notSelf(req, id);
      const r = await erasePerson(b.db, b.repo, { id: b.orgId, slug: b.orgSlug }, id);
      if (!r.ok) throw new ServiceError(r.status, r.code, r.message);
      auditFor(req)({ action: 'erase', person_id: id, account: 'erased', ok: true, count: r.deleted.traces });
      return { person: r.person, deleted: r.deleted };
    } catch (err) {
      auditFor(req)({ action: 'erase', person_id: id, ok: false, status: failedAs(err) });
      throw err;
    }
  });

  // The answers the service gave (break, reaches, cannot tell; pass, fail, not graded) per wavelength or pulse width.
  app.get('/v1/admin/stats/outcomes', async (req) => {
    const b = needDb();
    const q = parse(OutcomeStatsQuery, req.query);
    const w = usageWindow(q.from, q.to, config.database!.statsDailyDays);
    if ('error' in w) throw new ServiceError(400, 'invalid_request', w.error);
    const rows = await outcomeCounts(b.db, b.orgId, { ...w, by: q.by });
    return { from: w.from, to: w.to, by: q.by, rows };
  });

  // The page's click to accept the terms of use (src/web/terms.ts). Any credential with the read scope; only the current
  // version is accepted, and the agreement is audited (terms_accept, with the version and the usual who-fields). API and MCP
  // clients are not asked: their organization's agreement covers them (docs/data-handling.md).
  app.post('/v1/terms/accept', async (req) => {
    const b = parse(TermsAcceptBody, req.body);
    if (b.version !== termsVersion) {
      throw new ServiceError(409, 'terms_outdated', `These are not the current terms (version ${termsVersion}). Reload the page, read the current terms and agree again.`);
    }
    auditFor(req)({ action: 'terms_accept', terms_version: termsVersion });
    return { accepted: true, version: termsVersion, accepted_at: new Date().toISOString() };
  });

  let openapi: Record<string, unknown> | null = null;
  app.get('/openapi.json', async () => (openapi ??= buildOpenApi(config)));

  // ── traces ──
  async function readUpload(req: FastifyRequest, wantFields: string[]): Promise<{ bytes: Uint8Array; fileName: string; fields: Record<string, string> }> {
    const fields: Record<string, string> = {};
    if (req.isMultipart()) {
      let bytes: Uint8Array | null = null;
      let fileName = 'upload.sor';
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          if (bytes) {
            await part.toBuffer().catch(() => undefined);
            throw new ServiceError(400, 'invalid_request', 'Send one file per request.');
          }
          const buf = await part.toBuffer();
          if (part.file.truncated) throw new ServiceError(413, 'payload_too_large', `The file is over the ${config.maxUploadMb} MB limit.`);
          bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
          fileName = cleanFileName(part.filename);
        } else if (wantFields.includes(part.fieldname)) {
          fields[part.fieldname] = String(part.value ?? '');
        }
      }
      if (!bytes) throw new ServiceError(400, 'missing_file', 'Attach the .sor file as the multipart field "file".');
      return { bytes, fileName, fields };
    }
    const ct = String(req.headers['content-type'] ?? '');
    if (ct.startsWith('application/octet-stream') && Buffer.isBuffer(req.body)) {
      const q = parse(UploadQuery, req.query);
      const buf = req.body as Buffer;
      const nameHeader = req.headers['x-file-name'];
      return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), fileName: cleanFileName(q.name ?? (typeof nameHeader === 'string' ? nameHeader : 'upload.sor')), fields };
    }
    throw new ServiceError(415, 'unsupported_media_type', 'Send multipart/form-data with a "file" field, or application/octet-stream.');
  }

  function launchFrom(q: unknown, field?: string): number | undefined {
    const fromQuery = parse(UploadQuery, q).launch_m;
    if (fromQuery !== undefined) return fromQuery;
    if (field === undefined || field.trim() === '') return undefined;
    const n = Number(field);
    if (!Number.isFinite(n) || n < 0 || n > 50000) throw new ServiceError(400, 'invalid_request', 'launch_m must be 0 to 50000 meters.');
    return n;
  }

  /**
   * The two routes that take a file read it from multipart/form-data (and POST /v1/traces also from application/octet-stream)
   * up to MAX_UPLOAD_MB; any other body (JSON, text) is at most UPLOAD_JSON_MAX, refused with 413 from its Content-Length
   * before it is read, or as soon as more arrives when it sends none.
   */
  const jsonCapped = (fileTypes: readonly string[]) => async (req: FastifyRequest, _reply: FastifyReply, payload: Readable): Promise<Readable> => {
    const ct = String(req.headers['content-type'] ?? '').toLowerCase();
    if (fileTypes.some((t) => ct.startsWith(t))) return payload;
    const tooLarge = () => new ServiceError(413, 'payload_too_large', `A JSON body here is at most ${UPLOAD_JSON_MAX / 1024} KB. Send the .sor file as multipart/form-data${fileTypes.includes('application/octet-stream') ? ' or application/octet-stream' : ''}.`);
    const raw = req.headers['content-length'];
    if (typeof raw === 'string' && /^\d+$/.test(raw) && Number(raw) > UPLOAD_JSON_MAX) throw tooLarge();
    let seen = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > UPLOAD_JSON_MAX) cb(tooLarge());
        else cb(null, chunk);
      },
    });
    payload.on('error', (e) => counted.destroy(e));
    return payload.pipe(counted);
  };

  app.post('/v1/traces', { bodyLimit: uploadBodyLimit, preParsing: jsonCapped(['multipart/', 'application/octet-stream']) }, async (req, reply) => {
    const up = await readUpload(req, ['launch_m']);
    // A person's own upload may replace the analysis of a file they stored before, even when a label cannot be kept
    // (non-negotiable 7): what was dropped comes back in `carried`. /v1/ask and the MCP tools never pass this.
    const launchM = launchFrom(req.query, up.fields.launch_m);
    const { stored, fault, reused, carried } = await analyzeBytes(ctxFor(req), up.bytes, up.fileName, { launchM, allowLabelLoss: true });
    req.log.info({ trace: stored.id, size: stored.size, reused }, 'trace analyzed');
    const something = !!carried && (carried.labels_kept.length > 0 || carried.labels_dropped.length > 0 || carried.events_kept.length > 0);
    auditFor(req)({ action: 'upload', trace_id: stored.id, trace_sha: stored.sha256, ...(something ? carriedAudit(carried, launchM) : {}) });
    return reply.code(201).send({ id: stored.id, trace: publicTrace(stored.trace), fault, expected_length_m: stored.expectedM ?? null, expires_at: new Date(stored.expiresAt).toISOString(), ...(reused ? { reused: true } : {}), ...(something ? { carried } : {}) });
  });

  // The caller's own traces (never another key's): enough to rebuild the page's list after a reload. The full trace is
  // GET /v1/traces/:id.
  app.get('/v1/traces', async (req) => {
    // With a database: every trace the person keeps (TRACE_QUOTA_PER_PERSON, at most LIST_MAX_DB), and never more than that.
    const rows = await repo.listRows(principalOf(req), config.traceStore === 'database' ? Math.min(config.traceMaxPerKey, LIST_MAX_DB) : config.traceMaxPerKey);
    return { traces: rows, count: rows.length };
  });

  app.get('/v1/traces/:id', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const ctx = ctxFor(req);
    const s = await getStored(ctx, id);
    return { id: s.id, trace: publicTrace(s.trace), fault: safePick(deps, s.trace), expected_length_m: s.expectedM ?? null, expires_at: new Date(s.expiresAt).toISOString() };
  });

  app.get('/v1/traces/:id/samples', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const { max } = parse(SamplesQuery, req.query);
    const s = await getStored(ctxFor(req), id);
    const d = s.sor.data;
    const dec = decimate(d.samplesDb, d.n, max);
    // offset_m: display distance of sample 0 (the events' scale; negative with a launch cable offset set on the unit).
    const offsetM = (d as typeof d & { offsetM?: number }).offsetM ?? 0;
    return { id: s.id, n: d.n, spacing_m: d.spacingM, offset_m: offsetM, bin_samples: dec.binSamples, bin_m: dec.binSamples * d.spacingM, min: dec.min, max: dec.max };
  });

  // The trace picture the AI second opinion sees (deterministic, no model): ?view=overview (default) or ends.
  app.get('/v1/traces/:id/plot.png', async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    const q = parse(PlotQuery, req.query);
    const { image } = await tracePlot(ctxFor(req), id, q.view, q.expected_length_m);
    auditFor(req)({ action: 'export', trace_id: id, format: `plot-${q.view}` });
    return reply.header('content-type', 'image/png').header('cache-control', 'no-store').header('x-image-sha256', image.sha256).send(Buffer.from(image.png));
  });

  app.delete('/v1/traces/:id', async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    if (!(await repo.delete(principalOf(req), id))) throw new ServiceError(404, 'trace_not_found', `No trace ${id}.`);
    auditFor(req)({ action: 'delete', trace_id: id });
    return reply.code(204).send();
  });
  // Every trace this key or person keeps, expired or not, and (with a database) the stored files only they used; another
  // key's or person's traces, and a file another still uses, stay. Audited as delete with the count (ISC-56).
  // A failure is audited too (ok false, how it failed), like the erase: with a database the deletion commits in batches of
  // 500, so some traces may be gone already (review finding, 2026-12-15).
  app.delete('/v1/me/traces', async (req) => {
    let n: number;
    try {
      n = await repo.deleteAll(principalOf(req));
    } catch (err) {
      auditFor(req)({ action: 'delete', ok: false, status: failedAs(err) });
      throw err;
    }
    auditFor(req)({ action: 'delete', count: n });
    return { deleted: n };
  });

  // ── the OTDR workbench ──
  const traceOut = (s: Awaited<ReturnType<typeof getStored>>) => ({ id: s.id, trace: publicTrace(s.trace), fault: safePick(deps, s.trace), labels: s.trace.labels ?? [], expected_length_m: s.expectedM ?? null });
  /**
   * The expected length a person gives in a request: a number is kept for the trace (replacing the old one), null forgets
   * it, and no field leaves it as it is. A change is audited like a label. Only these REST routes set it (ask, grade, the
   * cable batch); no tool does.
   * Returns the entry as it is right after this request's own change (TraceRepo.setExpected: one step), or as read when the
   * request gives no length; null when the trace is not there. Its expectedM is the length every verdict of this request
   * uses. A route that records a grade grades this very entry and records against its rev: reading the trace again would
   * pick up another request's length set in between, and its rev, and record this request's grade under it.
   */
  const takeExpected = async (req: FastifyRequest, traceId: string, v: number | null | undefined): Promise<StoredTrace | null> => {
    if (v === undefined) return repo.get(principalOf(req), traceId);
    const r = await repo.setExpected(principalOf(req), traceId, v);
    if (r?.changed) auditFor(req)({ action: 'expected_length', trace_id: traceId, trace_sha: r.entry.sha256, expected_length_m: v });
    return r?.entry ?? null;
  };
  /**
   * The trace list keeps the latest outcome: a pass or a fail is recorded; a grade with no verdict (not graded, or cannot
   * tell whether the fiber reaches its expected length) clears the one before, so a reloaded page never shows a stale Pass.
   * Recorded only against the entry the grade was computed on (`rev`): a label, event or length changed meanwhile already
   * cleared it. A refusal (false: changed or gone) is not an error and is not reported: the field is memory only, and the
   * answer the caller gets is the grade it asked for; the list simply keeps no grade until the next one.
   */
  const recordGrade = async (req: FastifyRequest, s: { id: string; rev: number }, g: { pass: boolean; notGraded?: boolean }): Promise<void> => {
    await repo.recordGrade(principalOf(req), s.id, g.notGraded ? null : !!g.pass, s.rev);
  };
  const sendFile = (reply: FastifyReply, f: FileOut) => {
    // A fiber file says which expected length it used (meters, or none), so the page can show the same one.
    if (f.expectedLengthM !== undefined) reply.header('x-expected-length-m', f.expectedLengthM === null ? 'none' : String(f.expectedLengthM));
    return reply
      .header('content-type', f.contentType)
      .header('content-disposition', `attachment; filename="${f.fileName}"`)
      .header('cache-control', 'no-store')
      .send(Buffer.from(f.bytes));
  };

  app.post('/v1/traces/:id/labels', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(LabelBody, req.body);
    const s = await setEventLabel(ctxFor(req), id, b.event_id, b.role);
    auditFor(req)({ action: 'label', trace_id: s.id, trace_sha: s.sha256, event_id: b.event_id, role: b.role ?? 'cleared' });
    return traceOut(s);
  });
  app.delete('/v1/traces/:id/labels', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const s = await clearLabels(ctxFor(req), id);
    auditFor(req)({ action: 'label', trace_id: s.id, trace_sha: s.sha256, role: 'cleared-all' });
    return traceOut(s);
  });
  app.post('/v1/traces/:id/events', async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(EventAddBody, req.body);
    const r = await addManualEvent(ctxFor(req), id, b.x_m);
    auditFor(req)({ action: 'event_add', trace_id: r.stored.id, trace_sha: r.stored.sha256, event_id: r.event.id });
    return reply.code(201).send({ ...traceOut(r.stored), event: r.event, steps: r.steps, warnings: r.warnings });
  });
  app.delete('/v1/traces/:id/events/:eventId', async (req) => {
    const { id, eventId } = parse(EventParam, req.params);
    const s = await removeManualEvent(ctxFor(req), id, eventId);
    auditFor(req)({ action: 'event_remove', trace_id: s.id, trace_sha: s.sha256, event_id: eventId });
    return traceOut(s);
  });
  app.post('/v1/traces/:id/measure', async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(MeasureBody, req.body);
    // a client that closes the connection before the answer: its measurements that have not started are dropped
    const gone = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) gone.abort();
    };
    reply.raw.once('close', onClose);
    try {
      const ctx = { ...ctxFor(req), signal: gone.signal };
      return 'tools' in b ? await measureMany(ctx, id, b.tools) : await measure(ctx, id, b);
    } finally {
      reply.raw.off('close', onClose);
    }
  });
  app.post('/v1/traces/:id/grade', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(GradeBody, req.body ?? {});
    const before = await getStored(ctxFor(req), id);
    const { expected_length_m: given, ...rest } = b;
    // What would refuse the grade whatever the length (the profile, the span) is checked before a new length is kept, so a
    // refused grade changes nothing.
    if (given !== undefined) checkGradeArgs(before, rest);
    // Graded at the kept length (this request's, when it gives one), so what the list records is never length-blind, and
    // on the entry that length change returned, so the grade, the record and the length the reply names rest on one
    // version of the trace.
    const entry = await takeExpected(req, id, given);
    if (!entry) throw traceNotFound(ctxFor(req), id);
    const s = viewOf(entry);
    const g = await gradeStored(s, { ...rest, ...(s.expectedM !== undefined ? { expected_length_m: s.expectedM } : {}) });
    await recordGrade(req, s, g.grade);
    noteUsage(req, { ...traceDims(s), outcome: g.grade.notGraded ? 'not_graded' : g.grade.pass ? 'pass' : 'fail' });
    return { trace_id: g.stored.id, profile: g.grade.profile, span: g.span, grade: g.grade, quality: g.quality, expected_length_m: s.expectedM ?? null };
  });
  // The expected length a person gave for a trace, and nothing else: no grade, no ask, no model, one audit record. The page
  // sends each change of its length box here when no grade is on screen. REST only: no MCP or agent tool sets it.
  // One atomic change; the reply is the entry that change returned (another owner's trace is the same 404 as a missing one).
  app.put('/v1/traces/:id/expected-length', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(ExpectedLengthBody, req.body ?? {});
    const entry = await takeExpected(req, id, b.expected_length_m);
    if (!entry) throw traceNotFound(ctxFor(req), id);
    return { trace_id: id, expected_length_m: entry.expectedM ?? null };
  });
  app.get('/v1/traces/:id/quality', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const q = parse(QualityQuery, req.query);
    const r = await traceQuality(ctxFor(req), id, { expected_length_m: q.expected_length_m, other_wavelengths_nm: q.other_wavelengths_nm?.split(',').map(Number) });
    return { trace_id: r.stored.id, worst: r.worst, findings: r.findings };
  });
  app.get('/v1/profiles', async () => ({ default: DEFAULT_PROFILE_ID, profiles: listProfiles() }));
  app.post('/v1/compare', async (req) => {
    const b = parse(CompareBody, req.body);
    // The same fields as the MCP compare_traces record (tool, ok, trace, source).
    try {
      const r = await compareTraces(ctxFor(req), b.kind, b.a, b.b);
      auditFor(req)({ action: 'compare', tool: 'compare_traces', ok: true, trace_id: b.a, source: 'deterministic' });
      return r;
    } catch (err) {
      auditFor(req)({ action: 'compare', tool: 'compare_traces', ok: false, trace_id: b.a, source: 'deterministic' });
      throw err;
    }
  });
  app.post('/v1/cable', async (req) => {
    const b = parse(CableBody, req.body);
    const { expected_length_m: given, ...rest } = b;
    // Everything that refuses the batch is checked before any length is kept, so a refused batch changes nothing: the count
    // and the profile, then every id (in order; the first that is not the caller's answers 404, as cable() would).
    let c: Awaited<ReturnType<typeof cable>>;
    try {
      const ids = checkCableArgs(b);
      const read = new Map<string, StoredTrace>();
      for (const tid of ids) read.set(tid, await getStored(ctxFor(req), tid));
      // A length given for the batch is kept for each fiber; without one, each fiber is graded at its own kept length. Each
      // fiber whose length this request changed is graded on the entry that change returned (see takeExpected).
      if (given !== undefined) {
        for (const tid of ids) {
          const entry = await takeExpected(req, tid, given);
          if (!entry) throw traceNotFound(ctxFor(req), tid);
          read.set(tid, viewOf(entry));
        }
      }
      c = await cable(ctxFor(req), { ...rest, ...(given !== undefined && given !== null ? { expected_length_m: given } : {}) }, read);
    } catch (err) {
      auditFor(req)({ action: 'cable', tool: 'cable_summary', ok: false, count: new Set(b.trace_ids).size, source: 'deterministic' });
      throw err;
    }
    auditFor(req)({ action: 'cable', tool: 'cable_summary', ok: true, count: new Set(b.trace_ids).size, source: 'deterministic' });
    // Each fiber was graded at its kept length: record its pass or fail, or clear the old one when it has none, against the
    // entry it was graded on.
    const graded = new Map(c.stored.map((s) => [s.id, s]));
    for (const [tid, gr] of Object.entries(c.grades)) {
      const s = graded.get(tid);
      if ('error' in gr || !s) continue;
      await recordGrade(req, s, gr);
    }
    return { summary: c.summary, grades: c.grades };
  });

  const reportArgsOf = (req: FastifyRequest) => {
    const q = parse(ReportQuery, req.query);
    const end = (v: string | undefined) => (v === undefined ? undefined : /^\d+(\.\d+)?$/.test(v) ? Number(v) : v);
    return {
      profile: q.profile, launch_end: end(q.launch_end), receive_start: end(q.receive_start), receive_cable_m: q.receive_cable_m,
      connector_kind: q.connector_kind, expected_length_m: q.expected_length_m, bom: q.bom === '1',
      job: { title: q.title, company: q.company, tech: q.tech ?? req.user?.name ?? req.user?.email ?? undefined, date: new Date().toISOString().slice(0, 10) },
    };
  };
  for (const [suffix, format] of [['report.pdf', 'pdf'], ['events.csv', 'csv'], ['labeled.sor', 'sor']] as const) {
    app.get(`/v1/traces/:id/${suffix}`, async (req, reply) => {
      const { id } = parse(TraceIdParam, req.params);
      const ra = reportArgsOf(req);
      const f = await fiberFile(ctxFor(req), id, format, ra);
      auditFor(req)({ action: 'export', trace_id: id, format });
      return sendFile(reply, f);
    });
  }
  for (const format of ['pdf', 'csv'] as const) {
    app.post(`/v1/cable/report.${format}`, async (req, reply) => {
      const { expected_length_m: given, ...b } = parse(CableReportBody, req.body);
      // A file does not keep a length: the body's, else each fiber's kept one.
      const f = await cableFile(ctxFor(req), { ...b, ...(typeof given === 'number' ? { expected_length_m: given } : {}), format, job: { ...(b.job ?? {}), tech: b.job?.tech ?? req.user?.name ?? req.user?.email ?? undefined, date: b.job?.date ?? new Date().toISOString().slice(0, 10) } });
      auditFor(req)({ action: 'export', format: `cable-${format}` });
      return sendFile(reply, f);
    });
  }

  // ── ask and the AI second opinion: both hold a model call open, under the same limits ──
  /**
   * Run fn holding one ask slot: per key (ASK_MAX_PER_KEY, else 429 too_many_asks) and in total
   * (ASK_MAX_CONCURRENT, else 503 busy). /v1/ask and the review share the counters. The signal aborts when
   * the client goes away.
   */
  function checkAskSlot(req: FastifyRequest, reply: FastifyReply): number {
    const mine = asksByKey.get(req.keyId) ?? 0;
    if (mine >= config.ask.maxPerKey) {
      reply.header('retry-after', '5');
      throw new ServiceError(429, 'too_many_asks', `This key already has ${mine} ask(s) running (limit ${config.ask.maxPerKey}). Wait for them to finish.`);
    }
    if (asksTotal >= config.ask.maxConcurrent) {
      reply.header('retry-after', '5');
      throw new ServiceError(503, 'busy', 'Too many asks are running right now. Retry in a few seconds.');
    }
    return mine;
  }

  async function withAskSlot<T>(req: FastifyRequest, reply: FastifyReply, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const mine = checkAskSlot(req, reply);
    asksByKey.set(req.keyId, mine + 1);
    asksTotal++;
    const ac = new AbortController();
    openAsks.add(ac);
    const onClose = () => {
      if (!reply.raw.writableFinished) ac.abort();
    };
    reply.raw.on('close', onClose);
    try {
      const r = await fn(ac.signal);
      // Stopped by shutdown: whatever came back (the agent answers an abort with its deterministic fallback) is not the answer
      // the caller asked for. A clean error tells it to send the request again.
      if (stoppedByShutdown(ac.signal)) throw shutdownError();
      return r;
    } catch (err) {
      if (stoppedByShutdown(ac.signal)) throw shutdownError();
      throw err;
    } finally {
      openAsks.delete(ac);
      reply.raw.off('close', onClose);
      asksTotal--;
      const left = (asksByKey.get(req.keyId) ?? 1) - 1;
      if (left <= 0) asksByKey.delete(req.keyId);
      else asksByKey.set(req.keyId, left);
    }
  }

  // The file comes as multipart (which this limit does not cover: its own limits are the upload's); a JSON body is small.
  app.post('/v1/ask', { bodyLimit: UPLOAD_JSON_MAX, preParsing: jsonCapped(['multipart/']) }, async (req, reply) => {
    const ctx = ctxFor(req);
    // The deterministic answer alone, in the caller's unit: no model call, so it does not count against the ask limits.
    if (!req.isMultipart() && (req.body as { deterministic_only?: unknown } | null)?.deterministic_only === true) {
      const b = parse(AskJsonBody, req.body);
      await getStored(ctx, b.trace_id);
      // One length for the whole answer: the entry this request's own length change returned, pinned (ServiceCtx.pinned).
      const entry = await takeExpected(req, b.trace_id, b.expected_length_m);
      if (!entry) throw traceNotFound(ctx, b.trace_id);
      const pinned = viewOf(entry);
      const used = pinned.expectedM;
      const result = await deterministicAsk({ ...ctx, pinned }, { traceId: b.trace_id, expectedLengthM: used });
      // Read again after the answer: if the trace changed or went away meanwhile, the reply says so (the answer stays the
      // pinned entry's). The audit names the file the answer rests on.
      const now = await repo.get(principalOf(req), b.trace_id);
      auditFor(req)({
        action: 'ask',
        trace_id: b.trace_id,
        trace_sha: pinned.sha256,
        event_id: result.finding?.event_id,
        display_m: result.finding?.display_m ?? null,
        source: 'deterministic',
        deterministic_only: true,
      });
      noteUsage(req, { ...traceDims(pinned), outcome: result.finding?.continuity ?? result.continuity ?? null });
      const changed = changedWhileAnswering(pinned, now);
      return { ...result, ...(changed ? { warnings: [...result.warnings, changed] } : {}), expected_length_m: used ?? null };
    }
    // Read the upload before taking a slot: a slow or stalled upload must not hold one of the few AI slots
    // (a JSON body has already arrived by the time this handler runs).
    // When no slot is free, say so before the upload is read, and close the connection so it is not sent.
    // (The slot itself is taken below, after the upload; the check is repeated there.)
    if (req.isMultipart()) {
      try {
        checkAskSlot(req, reply);
      } catch (err) {
        reply.header('connection', 'close');
        throw err;
      }
    }
    const upload = req.isMultipart() ? await readUpload(req, ['note', 'expected_length_m', 'launch_m', 'units']) : null;
    // Concurrency: per key and in total (asks hold model calls open for up to AGENT_DEADLINE_MS).
    return withAskSlot(req, reply, async (signal) => {
      let traceId: string;
      let note = '';
      let expectedLengthM: number | undefined;
      let askUnits: ReturnType<typeof parseUnits> = null;
      let entry: StoredTrace | null;
      if (upload) {
        const up = upload;
        if (up.fields.units !== undefined && up.fields.units.trim() !== '' && !parseUnits(up.fields.units)) throw new ServiceError(400, 'invalid_units', badUnitsMessage(up.fields.units));
        askUnits = parseUnits(up.fields.units);
        note = (up.fields.note ?? '').slice(0, 4000);
        const el = up.fields.expected_length_m?.trim();
        if (el) {
          expectedLengthM = Number(el);
          if (!Number.isFinite(expectedLengthM) || expectedLengthM < 1 || expectedLengthM > 400000) throw new ServiceError(400, 'invalid_request', 'expected_length_m must be 1 to 400000 meters.');
        }
        traceId = (await analyzeBytes(ctx, up.bytes, up.fileName, { launchM: launchFrom({}, up.fields.launch_m) })).stored.id;
        entry = await takeExpected(req, traceId, expectedLengthM);
      } else {
        const b = parse(AskJsonBody, req.body);
        traceId = b.trace_id;
        note = b.note;
        await getStored(ctx, traceId);
        entry = await takeExpected(req, traceId, b.expected_length_m);
      }
      if (!entry) throw traceNotFound(ctx, traceId);
      // The ask rests on this one entry and its length (none when it has none) from here to the reply: the model's tool
      // calls, the deterministic reference and the rebuilt alternative all read it (ServiceCtx.pinned), and the reply names it.
      const pinned = viewOf(entry);
      expectedLengthM = pinned.expectedM;
      const askCtx: ServiceCtx = { ...ctx, pinned };
      // a failed model call is logged by its kind only (src/agent/loop.ts providerErrorKind), never the provider's text
      const onEvent = (e: { type: string; detail?: string }) => { if (e.type === 'model_error') req.log.warn({ trace: traceId, provider_error: e.detail }, 'model call failed'); };
      // once the provider was called, the ask is audited whatever happens after (the record says how it ended)
      let called = false;
      const run = () => ask(askCtx, { traceId, note, expectedLengthM }, { ...(opts.modelClient ? { client: opts.modelClient } : {}), signal, onEvent, onProviderCall: () => { called = true; } });
      // A multipart form can carry units too; it is read after the hook, so it applies here.
      // Ended by shutdown: the model may already have had the trace data, so the record is written, saying how it ended.
      const stopped = async () => {
        auditFor(req)({ action: 'ask', trace_id: traceId, trace_sha: pinned.sha256, status: 'shutting_down' });
        return shutdownError();
      };
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await (askUnits ? withUnits(askUnits, run) : run());
      } catch (err) {
        if (stoppedByShutdown(signal)) throw await stopped();
        if (called) {
          auditFor(req)({ action: 'ask', trace_id: traceId, trace_sha: pinned.sha256, status: failedAs(err) });
          noteUsage(req, { ...traceDims(pinned), aiModel: config.ai.model });
        }
        throw err;
      }
      if (stoppedByShutdown(signal)) throw await stopped(); // the agent answers an abort with its deterministic fallback: not what was asked
      req.log.info({ trace: traceId, deterministic: result.deterministic, fallback: result.fallback, disagreement: !!result.disagreement, steps: result.steps, ms: result.latencyMs }, 'ask answered');
      let now: Awaited<ReturnType<typeof repo.get>>;
      try {
        now = await repo.get(principalOf(req), traceId);
      } catch (err) {
        if (called) auditFor(req)({ action: 'ask', trace_id: traceId, trace_sha: pinned.sha256, status: failedAs(err) });
        throw err;
      }
      auditFor(req)({
        action: 'ask',
        trace_id: traceId,
        trace_sha: pinned.sha256,
        event_id: result.finding?.event_id,
        display_m: result.finding?.display_m ?? null,
        source: result.finding?.source ?? (result.deterministic ? 'deterministic' : 'model'),
        fallback: result.fallback,
      });
      // The model's name only when the provider was called: the configured name (never anything the model wrote).
      noteUsage(req, { ...traceDims(pinned), outcome: result.finding?.continuity ?? result.continuity ?? null, aiModel: called ? config.ai.model : null });
      const changed = changedWhileAnswering(pinned, now);
      return { ...result, ...(changed ? { warnings: [...result.warnings, changed] } : {}), expected_length_m: expectedLengthM ?? null };
    });
  });

  // The AI second opinion: advisory notes on the trace pictures. Opt-in (REVIEW_ENABLED), Anthropic only,
  // never run by /v1/ask and never part of its finding, verdict or next steps.
  app.post('/v1/traces/:id/review', { bodyLimit: 4096 }, async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(ReviewBody, req.body ?? {});
    if (!review.available) throw new ServiceError(409, 'review_unavailable', `The AI second opinion is not available here (${review.reason}).`);
    // 404 (also for another key's trace) before a slot is taken; the review then rests on this one read (ServiceCtx.pinned).
    const base = ctxFor(req);
    const pinned = await getStored(base, id);
    const ctx: ServiceCtx = { ...base, pinned };
    return withAskSlot(req, reply, async (signal) => {
      const anthropic = opts.modelClient instanceof Anthropic ? opts.modelClient : undefined;
      const stopped = async () => {
        auditFor(req)({ action: 'review', trace_id: id, trace_sha: pinned.sha256, status: 'shutting_down' });
        return shutdownError();
      };
      let r: Awaited<ReturnType<typeof reviewTrace>>;
      // once the provider was called, the review is audited whatever happens after (the record says how it ended)
      let called = false;
      try {
        r = await reviewTrace(ctx, { traceId: id, expectedLengthM: b.expected_length_m, includeImage: b.include_image }, { ...(anthropic ? { client: anthropic } : {}), signal, onProviderCall: () => { called = true; } });
      } catch (err) {
        if (stoppedByShutdown(signal)) throw await stopped();
        if (called) {
          auditFor(req)({ action: 'review', trace_id: id, trace_sha: pinned.sha256, status: failedAs(err) });
          noteUsage(req, { ...traceDims(pinned), aiModel: config.ai.review.model });
        }
        throw err;
      }
      if (stoppedByShutdown(signal)) throw await stopped();
      const now = await repo.get(principalOf(req), id);
      req.log.info({ trace: id, status: r.status, count: r.observations.length, dropped: r.dropped.count, ms: r.latency_ms }, 'review answered');
      auditFor(req)({ action: 'review', trace_id: id, trace_sha: pinned.sha256, count: r.observations.length, kinds: [...new Set(r.observations.map((o) => o.kind))], status: r.status });
      noteUsage(req, { ...traceDims(pinned), aiModel: called ? config.ai.review.model : null });
      const changed = changedWhileAnswering(pinned, now);
      return changed ? { ...r, warnings: [...(r.warnings ?? []), changed] } : r;
    });
  });

  // ── MCP (Streamable HTTP, stateless, JSON responses) ──
  const mcpHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    if (Array.isArray(req.body)) {
      // One message per request, so each tool call pays for itself: JSON-RPC batches would multiply tool calls per payment.
      return reply.code(400).send({ jsonrpc: '2.0', error: { code: -32600, message: 'Batch requests are not supported; send one JSON-RPC message per request.' }, id: null });
    }
    // A tool call costs what the HTTP route doing the same work costs (mcpToolCost): the rest of it is taken now, before
    // anything runs, from the bucket the request already paid from.
    const owed = mcpToolCost(req.body) - (req.rate?.paid ?? 0);
    if (owed > 0 && req.rate) {
      const rl = limiter.take(req.rate.key, owed);
      if (!rl.ok) {
        auditRefusal(req, 429, 'rate_limited');
        reply.header('retry-after', String(rl.retryAfterS));
        return reply.code(429).send(errBody('rate_limited', `Rate limit exceeded (${config.rateLimit.perMin} requests per minute; this tool costs ${mcpToolCost(req.body)}). Retry after ${rl.retryAfterS} s.`, req));
      }
      req.rate = { key: req.rate.key, paid: req.rate.paid + owed };
    }
    const server = createMcpServer(ctxFor(req));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const headers = { ...secHeaders, 'content-security-policy': JSON_CSP, 'x-request-id': req.id, ...(corsHeaders(config, req.headers.origin) ?? {}) };
    reply.hijack();
    for (const [k, v] of Object.entries(headers)) reply.raw.setHeader(k, v);
    reply.raw.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error({ err: { message: cleanText((err as Error).message, 200) } }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
      }
    }
  };
  /**
   * POST /mcp sent without Content-Length reserved only the JSON cap: as more arrives it reserves more, a megabyte at a time
   * up to the route's limit, by the same rules as a new body. Refused, the body is cut off with the budget's answer (429
   * too_many_uploads or 503 uploads_busy, Connection: close).
   */
  const mcpGrowing = async (req: FastifyRequest, _reply: FastifyReply, payload: Readable): Promise<Readable> => {
    const hold = req.bodyHold;
    if (!hold) return payload;
    let seen = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > hold.reserved && hold.reserved < mcpBodyLimit) {
          const more = Math.min(mcpBodyLimit - hold.reserved, Math.max(seen - hold.reserved, 1024 * 1024));
          const no = hold.grow(more);
          if (no === 'key') return cb(new ServiceError(429, 'too_many_uploads', `This key is already sending as much as it may at once (${config.bodies.perKeyBytes / (1024 * 1024)} MB of uploads and other request bodies). Wait for them to finish, then send this one.`));
          if (no === 'total') return cb(new ServiceError(503, 'uploads_busy', 'The server is receiving as many uploads as it can hold right now. Retry in a few seconds.'));
          hold.reserved += more;
        }
        cb(null, chunk);
      },
    });
    payload.on('error', (e) => counted.destroy(e));
    return payload.pipe(counted);
  };
  app.post('/mcp', { bodyLimit: mcpBodyLimit, preParsing: mcpGrowing }, mcpHandler);

  const mcpNotAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header('allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this MCP endpoint is stateless, use POST.' }, id: null });
  app.get('/mcp', mcpNotAllowed);
  app.delete('/mcp', mcpNotAllowed);

  return app;
}
