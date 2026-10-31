/**
 * Fastify app: REST API, the web page, OpenAPI, and the MCP Streamable HTTP endpoint.
 * Auth (API key) on everything except GET /healthz and the page shell. Consistent JSON errors,
 * request ids, security headers, per-key rate limit, and no secrets or file contents in logs.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import multipart from '@fastify/multipart';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import { ZodError, type z } from 'zod';
import { ask } from '../agent/index.js';
import { templateAnswer } from '../agent/deterministic.js';
import type { Config, Scope } from '../config.js';
import { agentApi, hashKey, redactedConfig, verifyApiKey } from '../config.js';
import { createMcpServer } from '../mcp/server.js';
import { TraceStore } from '../store.js';
import { reportArgs } from '../tools/compact.js';
import { cleanFileName, cleanText } from '../tools/sanitize.js';
import {
  analyzeBytes,
  decimate,
  findRoutes,
  getRoute,
  getStored,
  listRoutes,
  locateEvent,
  locateFault,
  makeAnalyzer,
  providerStatus,
  publicTrace,
  safePick,
  ServiceError,
  clearLabels,
  setEventLabel,
} from '../tools/service.js';
import { addManualEvent, cable, cableFile, compareTraces, fiberFile, gradeTrace, listProfiles, measure, measureMany, removeManualEvent, traceQuality, type FileOut } from '../tools/workbench.js';
import { DEFAULT_PROFILE_ID } from '../span/profiles.js';
import type { AuditEvent, Deps, ServiceCtx } from '../tools/types.js';
import { openAudit } from './audit.js';
import { loadPage } from '../web/page.js';
import { buildOpenApi } from './openapi.js';
import { AskJsonBody, CableBody, CableReportBody, CompareBody, DriveFilesQuery, DriveImportBody, EventAddBody, EventParam, FindRouteBody, GradeBody, LabelBody, LocateBody, LocateFaultBody, MeasureBody, QualityQuery, ReportQuery, RouteIdParam, RoutesQuery, SamplesQuery, TraceIdParam, UploadQuery } from './schemas.js';
import { driveList, driveReady, driveStatus, importDriveTrace } from '../drive/index.js';
import { corsHeaders, crossSiteWrite, hostAllowed, JSON_CSP, peerIsLocal, presentedKey, RateLimiter, securityHeaders } from './security.js';
import { Gate, looksLikeJwt, type FetchText } from './gate.js';

export interface AppOptions {
  config: Config;
  deps: Deps;
  store?: TraceStore;
  /** Fastify logger option; default: JSON logs at LOG_LEVEL with auth headers redacted. */
  logger?: boolean | Record<string, unknown>;
  /** Test hook: use this client for the agent (OpenAI-compatible for Bedrock Mantle, or Anthropic). */
  modelClient?: OpenAI | Anthropic;
  /** Where the default logger writes (default stdout). */
  logStream?: { write(s: string): void };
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
  }
}

/** The scope a route needs: read (status, routes, own traces), locate (upload, locate, delete, MCP), ask (AI). */
export function scopeFor(method: string, path: string): Scope {
  if (path === '/v1/ask') return 'ask';
  if (path === '/mcp') return 'locate';
  if (method === 'DELETE') return 'locate';
  // Labels and hand-added events change what the fault answer rests on.
  if (method === 'POST' && /^\/v1\/traces\/[a-f0-9]{16}\/(labels|events)$/.test(path)) return 'locate';
  if (method === 'POST' && (path === '/v1/traces' || path === '/v1/locate' || path === '/v1/locate-fault' || path === '/v1/drive/import')) return 'locate';
  return 'read';
}

const PUBLIC = new Set(['GET /healthz', 'HEAD /healthz', 'GET /', 'HEAD /', 'GET /favicon.svg', 'HEAD /favicon.svg']);

/** VETRO webhook deliveries: POST /v1/vetro/webhook/<VETRO_WEBHOOK_SECRET>. VETRO sends no API key and no signature. */
const WEBHOOK_PREFIX = '/v1/vetro/webhook';
const WEBHOOK_RE = /^\/v1\/vetro\/webhook\/([A-Za-z0-9_-]{1,256})$/;
const WEBHOOK_MAX_EVENTS = 10_000;

/** The request path as it may be logged or echoed: never the webhook secret, never the query string. */
export function safePath(url: string | undefined): string {
  const p = (url ?? '').split('?')[0];
  return p.startsWith(WEBHOOK_PREFIX + '/') ? WEBHOOK_PREFIX + '/[redacted]' : p;
}

/** Constant-time check of the path secret against VETRO_WEBHOOK_SECRET (sha256 digests). */
export function webhookSecretOk(config: Config, url: string | undefined): boolean {
  const want = config.vetroWebhook.secretHash;
  const m = WEBHOOK_RE.exec((url ?? '').split('?')[0]);
  if (!want || !m) return false;
  return timingSafeEqual(hashKey(m[1]), want);
}
const REQ_ID_RE = /^[A-Za-z0-9._:-]{8,64}$/;

function errBody(code: string, message: string, requestId: string, issues?: Array<{ path: string; message: string }>) {
  return { error: { code, message, request_id: requestId, ...(issues ? { issues } : {}) } };
}

function parse<T extends z.ZodTypeAny>(schema: T, v: unknown): z.infer<T> {
  return schema.parse(v ?? {});
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { config, deps } = opts;
  const store =
    opts.store ??
    new TraceStore({
      ttlMs: config.traceTtlMs,
      maxEntries: config.traceMax,
      maxBytes: config.traceMaxBytes,
      maxPerOwner: config.traceMaxPerKey,
      persistDir: config.persistDir,
      analyze: makeAnalyzer(deps),
    });
  const page = loadPage();
  const asksByKey = new Map<string, number>();
  let asksTotal = 0;
  const limiter = new RateLimiter(config.rateLimit.perMin, config.rateLimit.burst);
  const authFails = new RateLimiter(20, 10);
  const gate = config.auth.gate ? new Gate(config.auth.gate, opts.gateFetch ? { fetchText: opts.gateFetch } : {}) : null;
  const secHeaders = securityHeaders(config);

  const logger =
    opts.logger ??
    ({
      level: config.logLevel,
      redact: {
        paths: ['req.headers.authorization', 'req.headers["x-api-key"]', 'req.headers.cookie', 'req.headers["x-amzn-oidc-data"]', 'req.headers["cf-access-jwt-assertion"]', 'req.headers["x-goog-iap-jwt-assertion"]', 'req.headers["x-ms-token-aad-id-token"]', 'req.headers["x-ms-token-google-id-token"]'],
        censor: '[redacted]',
      },
      ...(opts.logStream ? { stream: opts.logStream } : {}),
      serializers: {
        req(req: { method: string; url: string; id: string }) {
          return { method: req.method, url: safePath(req.url), id: req.id };
        },
        res(res: { statusCode: number }) {
          return { statusCode: res.statusCode };
        },
      },
    } as Record<string, unknown>);

  const app = Fastify({
    logger,
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && REQ_ID_RE.test(h) ? h : randomUUID();
    },
  });

  const audit = openAudit(config.auditLog, (obj) => app.log.info(obj, 'audit'));
  const auditFor = (req: FastifyRequest) => (e: AuditEvent) => audit.write({ key_id: req.keyId, ...(req.user?.email ? { user: req.user.email } : {}), request_id: req.id, ...e });
  const ctxFor = (req: FastifyRequest): ServiceCtx => ({ config, store, deps, owner: req.keyId, audit: auditFor(req) });
  const spanOf = (a: { span_from?: string; span_to?: string | null; offset_ft?: number | null; structure?: string } | null | undefined): AuditEvent['span'] =>
    a ? { from: a.span_from ?? '', to: a.span_to ?? null, offset_ft: a.offset_ft ?? null, ...(a.structure ? { structure: a.structure } : {}) } : null;

  await app.register(multipart, {
    limits: { fileSize: config.maxUploadBytes, files: 1, fields: 8, fieldSize: 16 * 1024, parts: 12, headerPairs: 200 },
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: config.maxUploadBytes }, (_req, body, done) => done(null, body));

  app.addHook('onClose', async () => {
    store.close();
    audit.close();
  });

  // ── request pipeline: ids, host check, CORS, auth, rate limit ──
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    req.user = null;
    req.via = 'public';
    const mode = config.auth.mode;
    if (mode === 'local' && !peerIsLocal(req.socket?.remoteAddress)) {
      return reply.code(403).send(errBody('not_local', 'AUTH_MODE=local only serves this machine. Publish the port on 127.0.0.1 only, or use AUTH_MODE=proxy or apikey.', req.id));
    }
    if (!hostAllowed(config, req.headers.host)) {
      return reply.code(421).send(errBody('host_not_allowed', 'Without an API key this server only answers to localhost (open http://127.0.0.1:<port>).', req.id));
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
    // VETRO webhook: the path secret instead of an API key. A wrong or missing secret looks like any unknown path.
    if ((req.url ?? '').split('?')[0].startsWith(WEBHOOK_PREFIX)) {
      req.keyId = 'vetro-webhook';
      req.scopes = [];
      if (req.method !== 'POST' || !webhookSecretOk(config, req.url)) {
        const t = authFails.take('ip:' + ip);
        if (!t.ok) {
          reply.header('retry-after', String(t.retryAfterS));
          return reply.code(429).send(errBody('rate_limited', 'Too many failed attempts. Try again later.', req.id));
        }
        return reply.code(404).send(errBody('not_found', `No route ${req.method} ${safePath(req.url)}.`, req.id));
      }
      const rl = limiter.take('vetro-webhook', 1);
      if (!rl.ok) {
        reply.header('retry-after', String(rl.retryAfterS));
        return reply.code(429).send(errBody('rate_limited', `Rate limit exceeded. Retry after ${rl.retryAfterS} s.`, req.id));
      }
      return;
    }
    const fail = (status: 401 | 403 | 503, code: string, message: string) => {
      if (status === 401) {
        const t = authFails.take('ip:' + ip);
        if (!t.ok) {
          reply.header('retry-after', String(t.retryAfterS));
          return reply.code(429).send(errBody('rate_limited', 'Too many failed authentication attempts. Try again later.', req.id));
        }
        if (code === 'unauthorized') reply.header('www-authenticate', 'Bearer realm="backscatter"');
      }
      return reply.code(status).send(errBody(code, message, req.id));
    };
    let auth: { keyId: string; scopes: Scope[] };
    if (mode === 'proxy') {
      // An API key (scripts, MCP clients) if one is presented; otherwise the gate's signed token.
      const k = presentedKey(req.headers);
      if (k && !looksLikeJwt(k)) {
        const a = verifyApiKey(config, k);
        if (!a.ok) return fail(401, 'unauthorized', 'Invalid API key.');
        auth = a;
        req.via = 'key';
      } else {
        const g = await gate!.verify(req.headers);
        if (!g.ok) {
          req.log.warn({ reason: g.reason, present: g.present }, 'gate sign-in rejected');
          if (g.status === 503) return fail(503, 'auth_unavailable', `Sign-in cannot be checked right now: ${g.reason}. Try again shortly.`);
          if (g.status === 403) return fail(403, 'account_not_allowed', 'This account is signed in but not allowed to use this service. Ask the administrator to add it.');
          return fail(401, 'signin_required', g.present ? `Your sign-in could not be verified (${g.reason}). Reload the page to sign in again.` : 'Not signed in. Open this service through its sign-in page.');
        }
        auth = { keyId: g.user.id, scopes: config.auth.gate!.scopes };
        req.user = { email: g.user.email, name: g.user.name };
        req.via = 'gate';
      }
    } else {
      const a = verifyApiKey(config, presentedKey(req.headers));
      if (!a.ok) return fail(401, 'unauthorized', 'Missing or invalid API key. Send Authorization: Bearer <key> or X-API-Key.');
      auth = a;
      req.via = mode === 'apikey' ? 'key' : 'none';
    }
    // The browser sends these credentials by itself (no key, or the gate's cookie): refuse other sites' pages.
    if ((req.via === 'gate' || req.via === 'none') && crossSiteWrite(config, req.method, req.headers)) {
      return reply.code(403).send(errBody('cross_site', 'Requests from another site are refused.', req.id));
    }
    req.keyId = auth.keyId;
    req.scopes = auth.scopes;
    const need = scopeFor(req.method, (req.url ?? '').split('?')[0]);
    if (!auth.scopes.includes(need)) {
      return reply.code(403).send(errBody('forbidden', req.via === 'gate' ? `Signed-in users do not have the "${need}" scope here (AUTH_USER_SCOPES).` : `This API key does not have the "${need}" scope.`, req.id));
    }
    const cost = route.startsWith('POST /v1/ask') ? 5
      : route.startsWith('POST /v1/cable') ? 4
      : route === 'POST /v1/traces' || route.startsWith('POST /v1/drive/import') || route.startsWith('POST /v1/compare') || /\/report\.pdf$/.test(route) ? 2
      : 1;
    const rl = limiter.take(req.via === 'none' ? 'ip:' + ip : auth.keyId, cost);
    if (!rl.ok) {
      reply.header('retry-after', String(rl.retryAfterS));
      return reply.code(429).send(errBody('rate_limited', `Rate limit exceeded (${config.rateLimit.perMin} requests per minute). Retry after ${rl.retryAfterS} s.`, req.id));
    }
  });

  app.addHook('onSend', async (req, reply, payload) => {
    for (const [k, v] of Object.entries(secHeaders)) if (!reply.hasHeader(k)) reply.header(k, v);
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', JSON_CSP);
    return payload;
  });

  // ── errors ──
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string; validation?: unknown }, req, reply) => {
    if (err instanceof ServiceError) {
      return reply.code(err.status).send(errBody(err.code, err.message, req.id));
    }
    if (err instanceof ZodError) {
      const issues = err.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message }));
      return reply.code(400).send(errBody('invalid_request', 'The request is not valid: ' + issues.map((i) => `${i.path || 'body'}: ${i.message}`).join('; '), req.id, issues));
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (err.code === 'FST_FILES_LIMIT') return reply.code(400).send(errBody('too_many_files', 'Send one file per request.', req.id));
    if (err.code === 'FST_PARTS_LIMIT' || err.code === 'FST_FIELDS_LIMIT') return reply.code(400).send(errBody('too_many_parts', 'Too many form fields in the upload.', req.id));
    if (err.code === 'FST_PROTO_VIOLATION' || err.code === 'FST_INVALID_MULTIPART_CONTENT_TYPE') return reply.code(400).send(errBody('bad_multipart', 'The multipart body is malformed.', req.id));
    if (status === 413 || err.code === 'FST_REQ_FILE_TOO_LARGE' || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send(errBody('payload_too_large', `The upload is larger than MAX_UPLOAD_MB (${config.maxUploadMb} MB).`, req.id));
    }
    if (status === 415) return reply.code(415).send(errBody('unsupported_media_type', 'Unsupported Content-Type.', req.id));
    if (status >= 400 && status < 500) {
      const code = err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err.name === 'SyntaxError' ? 'invalid_json' : 'bad_request';
      return reply.code(status).send(errBody(code, cleanText(err.message, 200) || 'Bad request.', req.id));
    }
    req.log.error({ err: { name: err.name, message: cleanText(err.message, 300), stack: err.stack } }, 'unhandled error');
    return reply.code(500).send(errBody('internal_error', 'Internal error. Quote the request id when reporting it.', req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errBody('not_found', `No route ${req.method} ${cleanText(safePath(req.url), 100)}.`, req.id));
  });

  // ── public ──
  app.get('/healthz', async () => ({ ok: true }));

  app.get('/', async (_req, reply) => {
    reply.header('content-security-policy', page.csp);
    reply.header('cache-control', 'no-store');
    return reply.type('text/html; charset=utf-8').send(page.html);
  });
  app.get('/favicon.svg', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=86400');
    return reply.type('image/svg+xml').send(page.favicon);
  });

  // ── status / docs ──
  app.get('/v1/status', async (req) => {
    const ctx = ctxFor(req);
    const s = store.stats();
    return {
      service: 'backscatter-api',
      version: config.version,
      environment: config.environment,
      auth: { mode: config.auth.mode, via: req.via, key_id: req.keyId, scopes: req.scopes, user: req.user?.email ?? null, name: req.user?.name ?? null, gate: config.auth.gate?.preset ?? null },
      providers: providerStatus(ctx),
      ai: { provider: config.ai.provider, model: config.ai.provider === 'off' ? null : config.ai.model, api: agentApi(config), max_steps: config.ai.maxSteps },
      store: { entries: s.entries, persist: s.persist ? 'disk' : 'memory', ttl_min: Math.round(s.ttlMs / 60000) },
      limits: { max_upload_mb: config.maxUploadMb, rate_limit_per_min: config.rateLimit.perMin },
      mcp: { http: '/mcp', file_root: !!config.mcpFileRoot },
      drive: { ...driveReady(config.drive), mode: config.drive.mode },
      config: redactedConfig(config),
    };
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
          if (part.file.truncated) throw new ServiceError(413, 'payload_too_large', `The upload is larger than MAX_UPLOAD_MB (${config.maxUploadMb} MB).`);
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

  app.post('/v1/traces', { bodyLimit: config.maxUploadBytes + 64 * 1024 }, async (req, reply) => {
    const up = await readUpload(req, ['launch_m']);
    const { stored, fault, reused } = await analyzeBytes(ctxFor(req), up.bytes, up.fileName, { launchM: launchFrom(req.query, up.fields.launch_m) });
    req.log.info({ trace: stored.id, size: stored.size, reused }, 'trace analyzed');
    auditFor(req)({ action: 'upload', trace_id: stored.id, trace_sha: stored.sha256 });
    return reply.code(201).send({ id: stored.id, trace: publicTrace(stored.trace), fault, expires_at: new Date(stored.expiresAt).toISOString() });
  });

  // ── Google Drive (read-only, configured folders only) ──
  app.get('/v1/drive', async () => driveStatus(config));

  app.get('/v1/drive/files', async (req) => {
    const q = parse(DriveFilesQuery, req.query);
    return driveList(ctxFor(req), { folder: q.folder, query: q.q, pageToken: q.page });
  });

  app.post('/v1/drive/import', async (req, reply) => {
    const b = parse(DriveImportBody, req.body);
    const { stored, fault, reused, drive } = await importDriveTrace(ctxFor(req), b.file, { launchM: b.launch_m });
    req.log.info({ trace: stored.id, size: stored.size, reused, drive_file: drive.file_id }, 'trace analyzed from Google Drive');
    auditFor(req)({ action: 'upload', trace_id: stored.id, trace_sha: stored.sha256, drive_file_id: drive.file_id });
    return reply.code(201).send({ id: stored.id, trace: publicTrace(stored.trace), fault, expires_at: new Date(stored.expiresAt).toISOString(), drive });
  });

  app.get('/v1/traces/:id', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const ctx = ctxFor(req);
    const s = getStored(ctx, id);
    return { id: s.id, trace: publicTrace(s.trace), fault: safePick(deps, s.trace), expires_at: new Date(s.expiresAt).toISOString() };
  });

  app.get('/v1/traces/:id/samples', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const { max } = parse(SamplesQuery, req.query);
    const s = getStored(ctxFor(req), id);
    const d = s.sor.data;
    const dec = decimate(d.samplesDb, d.n, max);
    return { id: s.id, n: d.n, spacing_m: d.spacingM, bin_samples: dec.binSamples, bin_m: dec.binSamples * d.spacingM, min: dec.min, max: dec.max };
  });

  app.delete('/v1/traces/:id', async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    if (!store.delete(req.keyId, id)) throw new ServiceError(404, 'trace_not_found', `No trace ${id}.`);
    auditFor(req)({ action: 'delete', trace_id: id });
    return reply.code(204).send();
  });

  // ── the OTDR workbench ──
  const traceOut = (s: ReturnType<typeof getStored>) => ({ id: s.id, trace: publicTrace(s.trace), fault: safePick(deps, s.trace), labels: s.trace.labels ?? [] });
  const sendFile = (reply: FastifyReply, f: FileOut) =>
    reply
      .header('content-type', f.contentType)
      .header('content-disposition', `attachment; filename="${f.fileName}"`)
      .header('cache-control', 'no-store')
      .send(Buffer.from(f.bytes));

  app.post('/v1/traces/:id/labels', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(LabelBody, req.body);
    const s = setEventLabel(ctxFor(req), id, b.event_id, b.role);
    auditFor(req)({ action: 'label', trace_id: s.id, trace_sha: s.sha256, event_id: b.event_id, role: b.role ?? 'cleared' });
    return traceOut(s);
  });
  app.delete('/v1/traces/:id/labels', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const s = clearLabels(ctxFor(req), id);
    auditFor(req)({ action: 'label', trace_id: s.id, trace_sha: s.sha256, role: 'cleared-all' });
    return traceOut(s);
  });
  app.post('/v1/traces/:id/events', async (req, reply) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(EventAddBody, req.body);
    const r = addManualEvent(ctxFor(req), id, b.x_m);
    auditFor(req)({ action: 'event_add', trace_id: r.stored.id, trace_sha: r.stored.sha256, event_id: r.event.id });
    return reply.code(201).send({ ...traceOut(r.stored), event: r.event, steps: r.steps, warnings: r.warnings });
  });
  app.delete('/v1/traces/:id/events/:eventId', async (req) => {
    const { id, eventId } = parse(EventParam, req.params);
    const s = removeManualEvent(ctxFor(req), id, eventId);
    auditFor(req)({ action: 'event_remove', trace_id: s.id, trace_sha: s.sha256, event_id: eventId });
    return traceOut(s);
  });
  app.post('/v1/traces/:id/measure', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const b = parse(MeasureBody, req.body);
    return 'tools' in b ? measureMany(ctxFor(req), id, b.tools) : measure(ctxFor(req), id, b);
  });
  app.post('/v1/traces/:id/grade', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const g = await gradeTrace(ctxFor(req), id, parse(GradeBody, req.body ?? {}));
    return { trace_id: g.stored.id, profile: g.grade.profile, span: g.span, grade: g.grade, quality: g.quality };
  });
  app.get('/v1/traces/:id/quality', async (req) => {
    const { id } = parse(TraceIdParam, req.params);
    const q = parse(QualityQuery, req.query);
    const r = await traceQuality(ctxFor(req), id, { route_id: q.route_id, expected_length_m: q.expected_length_m, other_wavelengths_nm: q.other_wavelengths_nm?.split(',').map(Number) });
    return { trace_id: r.stored.id, worst: r.worst, findings: r.findings };
  });
  app.get('/v1/profiles', async () => ({ default: DEFAULT_PROFILE_ID, profiles: listProfiles() }));
  // Placing a result on the route is a locate: it needs the locate scope, like /v1/locate.
  const needLocate = (req: FastifyRequest, asked: boolean | undefined) => {
    if (asked && !req.scopes.includes('locate')) throw new ServiceError(403, 'forbidden', 'Placing the result on the route needs the "locate" scope.');
  };
  app.post('/v1/compare', async (req) => {
    const b = parse(CompareBody, req.body);
    needLocate(req, b.locate);
    return compareTraces(ctxFor(req), b.kind, b.a, b.b, { locate: b.locate, route_id: b.route_id });
  });
  app.post('/v1/cable', async (req) => {
    const b = parse(CableBody, req.body);
    needLocate(req, b.locate);
    const c = await cable(ctxFor(req), b);
    return { summary: c.summary, grades: c.grades, ...(c.locate ? { locate: c.locate } : {}) };
  });

  const reportArgsOf = (req: FastifyRequest) => {
    const q = parse(ReportQuery, req.query);
    const end = (v: string | undefined) => (v === undefined ? undefined : /^\d+(\.\d+)?$/.test(v) ? Number(v) : v);
    return {
      profile: q.profile, route_id: q.route_id, launch_end: end(q.launch_end), receive_start: end(q.receive_start), receive_cable_m: q.receive_cable_m,
      connector_kind: q.connector_kind, fault: q.fault === '1', bom: q.bom === '1',
      job: { title: q.title, company: q.company, tech: q.tech ?? req.user?.name ?? req.user?.email ?? undefined, date: new Date().toISOString().slice(0, 10) },
    };
  };
  for (const [suffix, format] of [['report.pdf', 'pdf'], ['events.csv', 'csv'], ['labeled.sor', 'sor']] as const) {
    app.get(`/v1/traces/:id/${suffix}`, async (req, reply) => {
      const { id } = parse(TraceIdParam, req.params);
      const ra = reportArgsOf(req);
      needLocate(req, ra.fault);
      const f = await fiberFile(ctxFor(req), id, format, ra);
      auditFor(req)({ action: 'export', trace_id: id, format });
      return sendFile(reply, f);
    });
  }
  for (const format of ['pdf', 'csv'] as const) {
    app.post(`/v1/cable/report.${format}`, async (req, reply) => {
      const b = parse(CableReportBody, req.body);
      const f = await cableFile(ctxFor(req), { ...b, format, job: { ...(b.job ?? {}), tech: b.job?.tech ?? req.user?.name ?? req.user?.email ?? undefined, date: b.job?.date ?? new Date().toISOString().slice(0, 10) } });
      auditFor(req)({ action: 'export', format: `cable-${format}` });
      return sendFile(reply, f);
    });
  }

  // ── routes ──
  app.get('/v1/routes', async (req) => {
    const { q } = parse(RoutesQuery, req.query);
    return { routes: await listRoutes(ctxFor(req), q) };
  });

  app.get('/v1/routes/:id', async (req) => {
    const { id } = parse(RouteIdParam, req.params);
    return { route: await getRoute(ctxFor(req), id) };
  });

  app.post('/v1/routes/find', async (req) => {
    const b = parse(FindRouteBody, req.body);
    const candidates = await findRoutes(ctxFor(req), { cableId: b.cable_id, fiberId: b.fiber_id, locationA: b.location_a, locationB: b.location_b, text: b.text });
    return { candidates };
  });

  // ── locate ──
  app.post('/v1/locate', async (req) => {
    const b = parse(LocateBody, req.body);
    const o = await locateEvent(ctxFor(req), {
      traceId: b.trace_id,
      routeId: b.route_id,
      eventId: b.event_id,
      displayM: b.display_m,
      direction: b.direction,
      launchM: b.launch_m,
      helixFactorPct: b.helix_factor_pct,
      calibrate: b.calibrate,
    });
    auditFor(req)({ action: 'locate', trace_id: o.stored.id, trace_sha: o.stored.sha256, route_id: o.route.id, span: spanOf(reportArgs(o.route, o.result) as never), source: 'deterministic' });
    return {
      trace_id: o.stored.id,
      route_id: o.route.id,
      event: o.event,
      display_m: o.displayM,
      input: o.input,
      direction_why: o.directionWhy,
      result: o.result,
      notes: o.notes,
      ...(o.labeled ? { marked_by_hand: o.labeled } : {}),
      report_location_args: reportArgs(o.route, o.result),
    };
  });

  app.post('/v1/locate-fault', async (req) => {
    const b = parse(LocateFaultBody, req.body);
    const o = await locateFault(ctxFor(req), { traceId: b.trace_id, routeId: b.route_id });
    auditFor(req)({ action: 'locate_fault', trace_id: o.stored.id, trace_sha: o.stored.sha256, route_id: o.route.id, span: spanOf(reportArgs(o.route, o.result) as never), source: 'deterministic' });
    return {
      trace_id: o.stored.id,
      route_id: o.route.id,
      route_name: o.route.name,
      answer: templateAnswer(o),
      confidence: o.confidence,
      fault: o.fault,
      route_choice: o.routeChoice,
      input: o.input,
      direction_why: o.directionWhy,
      result: o.result,
      alternatives: o.alternatives,
      warnings: o.warnings,
      ...(o.labeled ? { marked_by_hand: o.labeled } : {}),
      report_location_args: reportArgs(o.route, o.result),
    };
  });

  // ── ask ──
  app.post('/v1/ask', { bodyLimit: config.maxUploadBytes + 64 * 1024 }, async (req, reply) => {
    const ctx = ctxFor(req);
    // Concurrency: per key and in total (asks hold model calls open for up to AGENT_DEADLINE_MS).
    const mine = asksByKey.get(req.keyId) ?? 0;
    if (mine >= config.ask.maxPerKey) {
      reply.header('retry-after', '5');
      throw new ServiceError(429, 'too_many_asks', `This key already has ${mine} ask(s) running (limit ${config.ask.maxPerKey}). Wait for them to finish.`);
    }
    if (asksTotal >= config.ask.maxConcurrent) {
      reply.header('retry-after', '5');
      throw new ServiceError(503, 'busy', 'Too many asks are running right now. Retry in a few seconds.');
    }
    asksByKey.set(req.keyId, mine + 1);
    asksTotal++;
    const ac = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) ac.abort();
    };
    reply.raw.on('close', onClose);
    try {
      let traceId: string;
      let note = '';
      let routeId: string | undefined;
      if (req.isMultipart()) {
        const up = await readUpload(req, ['note', 'route_id', 'launch_m']);
        note = (up.fields.note ?? '').slice(0, 4000);
        routeId = up.fields.route_id?.trim() || undefined;
        if (routeId && routeId.length > 200) throw new ServiceError(400, 'invalid_request', 'route_id is too long.');
        traceId = (await analyzeBytes(ctx, up.bytes, up.fileName, { launchM: launchFrom({}, up.fields.launch_m) })).stored.id;
      } else {
        const b = parse(AskJsonBody, req.body);
        traceId = b.trace_id;
        note = b.note;
        routeId = b.route_id;
      }
      const result = await ask(ctx, { traceId, note, routeId }, { ...(opts.modelClient ? { client: opts.modelClient } : {}), signal: ac.signal });
      req.log.info({ trace: traceId, deterministic: result.deterministic, fallback: result.fallback, disagreement: !!result.disagreement, steps: result.steps, ms: result.latencyMs }, 'ask answered');
      const st = store.get(req.keyId, traceId);
      auditFor(req)({
        action: 'ask',
        trace_id: traceId,
        trace_sha: st?.sha256,
        route_id: result.location?.route_id ?? null,
        span: spanOf(result.location),
        source: result.location?.source ?? (result.deterministic ? 'deterministic' : 'model'),
        fallback: result.fallback,
      });
      return result;
    } finally {
      reply.raw.off('close', onClose);
      asksTotal--;
      const left = (asksByKey.get(req.keyId) ?? 1) - 1;
      if (left <= 0) asksByKey.delete(req.keyId);
      else asksByKey.set(req.keyId, left);
    }
  });

  // ── MCP (Streamable HTTP, stateless, JSON responses) ──
  const mcpBodyLimit = Math.ceil((config.maxUploadBytes * 4) / 3) + 256 * 1024;
  const mcpHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    if (Array.isArray(req.body)) {
      // One rate-limit token per request: JSON-RPC batches would multiply tool calls per token.
      return reply.code(400).send({ jsonrpc: '2.0', error: { code: -32600, message: 'Batch requests are not supported; send one JSON-RPC message per request.' }, id: null });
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
  app.post('/mcp', { bodyLimit: mcpBodyLimit }, mcpHandler);

  // ── VETRO webhook receiver ──
  // VETRO POSTs an array of minimal events ({meta:{eventType}, data:{vetro_id}}) and retries non-2xx with
  // backoff, so this answers at once. It fetches nothing: it drops the cached feature pages, and the next
  // route build reads the current features from VETRO (within the client-side rate budget).
  app.post('/v1/vetro/webhook/:secret', async (req, reply) => {
    const body = req.body as unknown;
    const events = Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : null;
    if (!events) return reply.code(400).send(errBody('invalid_request', 'Expected a JSON array of VETRO webhook events.', req.id));
    if (events.length > WEBHOOK_MAX_EVENTS) return reply.code(413).send(errBody('payload_too_large', `More than ${WEBHOOK_MAX_EVENTS} events in one delivery.`, req.id));
    const counts: Record<string, number> = {};
    let plantChanged = false;
    for (const ev of events) {
      const raw = (ev as { meta?: { eventType?: unknown } } | null)?.meta?.eventType;
      const type = typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : 'unknown';
      if (Object.keys(counts).length < 20 || type in counts) counts[type] = (counts[type] ?? 0) + 1;
      // feature and change set events change the plant; so might anything this receiver does not recognize
      if (type === 'unknown' || /^(feature|changeSet)\./.test(type)) plantChanged = true;
    }
    let invalidated = 0;
    if (plantChanged) {
      for (const p of deps.providers()) {
        if (typeof p.invalidate === 'function') {
          p.invalidate();
          invalidated++;
        }
      }
    }
    audit.write({ key_id: 'vetro-webhook', request_id: req.id, action: 'vetro_webhook', events: counts, invalidated, ok: true });
    return { ok: true, received: events.length, events: counts, invalidated };
  });
  const mcpNotAllowed = async (_req: FastifyRequest, reply: FastifyReply) =>
    reply.code(405).header('allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this MCP endpoint is stateless, use POST.' }, id: null });
  app.get('/mcp', mcpNotAllowed);
  app.delete('/mcp', mcpNotAllowed);

  return app;
}
