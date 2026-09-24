/**
 * VETRO provider: a gated, declarative, mapping-driven HTTP adapter. Owner: locate agent.
 *
 * This file ships with NO VETRO endpoints, field names, auth scheme or splice semantics. Everything
 * tenant-specific lives in a mapping file written from the tenant's API docs (docs/vetro-adapter.md):
 *   VETRO_BASE_URL     https://... (http only for localhost, or with VETRO_ALLOW_HTTP=true)
 *   VETRO_TOKEN        the API token, or VETRO_TOKEN_FILE with the token in it
 *   VETRO_MAPPING      path to the JSON mapping (VetroMappingSchema below)
 * Until all three are present and the mapping validates (no "<from tenant docs>" placeholders left),
 * ready = false and `status` says exactly what is missing.
 *
 * Safety: request paths are templates relative to the base URL (no other host can be reached, redirects
 * are not followed, next-page URLs must stay on the base URL); {{token}} may only appear in headers or
 * query values; the token is redacted from every error and log line; timeouts, bounded retries with
 * jitter, a page limit, a response size limit and a minimum interval between requests; every mapped
 * result is validated (route summaries with zod, routes with the PlantRoute schema) before use.
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { PlantProvider, PlantRoute, RouteHint, RouteStructure, RouteSummary, StructureKind } from '../../contract.js';
import { assembleStructures, type StructureRecord } from '../assemble.js';
import { haversineFt, lineCoords, pointCoords } from '../geo.js';
import { HttpError, redact, requestJson, type HttpOptions } from '../http.js';
import { scoreRoute } from '../match.js';
import { StructureKindSchema, validateRoute } from '../schema.js';
import { asNumber, asString, FieldSpecSchema, resolveField, selectAll, selectOne, type FieldSpec } from '../select.js';
import { fmt } from '../fiber.js';

export const PLACEHOLDER = '<from tenant docs>';

/**
 * Ids and path values: letters, digits, _ . : - only (no slash, no percent, no spaces), not "." or "..",
 * at most 200 characters. Anything else never reaches a request path.
 */
export const SAFE_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
export function isSafeId(v: string): boolean {
  return SAFE_ID.test(v) && v !== '.' && v !== '..';
}

/** RFC 3986 strict percent-encoding of one path segment (encodeURIComponent leaves !'()* alone). */
export function encodePathSegment(v: string): string {
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export class UnsafeIdError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'UnsafeIdError';
  }
}

// ───────────────────────────── mapping schema ─────────────────────────────

const RequestSchema = z.strictObject({
  method: z.enum(['GET', 'POST']).optional(),
  path: z.string().min(1),                                  // relative to VETRO_BASE_URL, placeholders allowed
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),                             // JSON body for POST; string leaves are templated
});

const PaginationSchema = z.discriminatedUnion('style', [
  z.strictObject({ style: z.literal('none') }),
  z.strictObject({ style: z.literal('page'), pageParam: z.string().min(1), sizeParam: z.string().min(1).optional(), pageSize: z.number().int().positive().optional(), firstPage: z.number().int().min(0).optional() }),
  z.strictObject({ style: z.literal('offset'), offsetParam: z.string().min(1), limitParam: z.string().min(1), pageSize: z.number().int().positive() }),
  z.strictObject({ style: z.literal('cursor'), cursorParam: z.string().min(1), nextCursor: z.string().min(1), sizeParam: z.string().min(1).optional(), pageSize: z.number().int().positive().optional() }),
  z.strictObject({ style: z.literal('next-url'), nextUrl: z.string().min(1) }),
]);

const collection = {
  request: RequestSchema,
  pagination: PaginationSchema.optional(),
  items: z.string().min(1),                                 // selector to the list of items in each page
  maxPages: z.number().int().positive().max(1000).optional(),
};

const ListOpSchema = z.strictObject({
  ...collection,
  fields: z.strictObject({
    id: FieldSpecSchema,
    name: FieldSpecSchema,
    cableName: FieldSpecSchema.optional(),
    aEnd: FieldSpecSchema.optional(),
    bEnd: FieldSpecSchema.optional(),
    lengthFt: FieldSpecSchema.optional(),
    structures: FieldSpecSchema.optional(),
  }),
});

const pointFields = {
  lat: FieldSpecSchema.optional(),
  lon: FieldSpecSchema.optional(),
  coordinates: FieldSpecSchema.optional(),                  // [lon, lat]
  geometry: FieldSpecSchema.optional(),                     // a GeoJSON Point
};

const StructuresOpSchema = z.strictObject({
  ...collection,
  fields: z.strictObject({
    id: FieldSpecSchema,
    kind: FieldSpecSchema.optional(),
    label: FieldSpecSchema.optional(),
    sequence: FieldSpecSchema.optional(),
    spanFt: FieldSpecSchema.optional(),
    spanType: FieldSpecSchema.optional(),
    spanCableFt: FieldSpecSchema.optional(),
    riserFt: FieldSpecSchema.optional(),
    slackFt: FieldSpecSchema.optional(),
    mark: FieldSpecSchema.optional(),
    markOut: FieldSpecSchema.optional(),
    patch: FieldSpecSchema.optional(),
    note: FieldSpecSchema.optional(),
    ...pointFields,
  }),
  kindMap: z.record(z.string(), StructureKindSchema).optional(),
  defaultKind: StructureKindSchema.optional(),
  spanTypeMap: z.record(z.string(), z.enum(['aerial', 'ug'])).optional(),
  spanRef: z.enum(['arriving', 'leaving']).optional(),
});

const AttachSchema = z.strictObject({ by: z.enum(['structureRef', 'nearest']), maxDistanceFt: z.number().positive().optional() });

const SlackOpSchema = z.strictObject({
  ...collection,
  fields: z.strictObject({ structureRef: FieldSpecSchema.optional(), lengthFt: FieldSpecSchema, ...pointFields }),
  attach: AttachSchema,
});

const SpliceOpSchema = z.strictObject({
  ...collection,
  fields: z.strictObject({
    structureRef: FieldSpecSchema.optional(),
    id: FieldSpecSchema,
    coilFtEachSide: FieldSpecSchema.optional(),     // coil stored on each side of the closure
    coilFtTotal: FieldSpecSchema.optional(),        // all the coil stored at the closure
    coilFt: FieldSpecSchema.optional(),             // deprecated: read as each side
    reelAfter: FieldSpecSchema.optional(),
    markStart: FieldSpecSchema.optional(),
    markDir: FieldSpecSchema.optional(),
    fiberTypeAfter: FieldSpecSchema.optional(),
    note: FieldSpecSchema.optional(),
    ...pointFields,
  }),
  attach: AttachSchema,
});

const gi = z.record(z.string().regex(/^\d{3,4}$/), z.number().min(1.4).max(1.55));

const GetRouteOpSchema = z.strictObject({
  cable: z.strictObject({
    request: RequestSchema,
    root: z.string().optional(),                            // selector to the cable object in the response
    vars: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), FieldSpecSchema).optional(), // values for {{vars.X}} in later requests
    fields: z.strictObject({
      name: FieldSpecSchema,
      routeName: FieldSpecSchema.optional(),
      fiberType: FieldSpecSchema.optional(),
      count: FieldSpecSchema.optional(),
      helixFactorPct: FieldSpecSchema.optional(),
      sagPct: FieldSpecSchema.optional(),
      spec: FieldSpecSchema.optional(),
      groupIndex1310: FieldSpecSchema.optional(),
      groupIndex1550: FieldSpecSchema.optional(),
      groupIndex1625: FieldSpecSchema.optional(),
      groupIndex1650: FieldSpecSchema.optional(),
      aEndName: FieldSpecSchema.optional(),
      bEndName: FieldSpecSchema.optional(),
      aEndStructureId: FieldSpecSchema.optional(),
      ifcFt: FieldSpecSchema.optional(),
      entranceCoilFt: FieldSpecSchema.optional(),
      geometry: FieldSpecSchema.optional(),                 // GeoJSON LineString / MultiLineString or its coordinates
    }),
  }),
  structures: StructuresOpSchema,
  slack: SlackOpSchema.optional(),
  splices: SpliceOpSchema.optional(),
  order: z.enum(['sequence', 'geometry', 'given']).optional(),
  maxOffsetFt: z.number().positive().optional(),
  defaults: z.strictObject({
    fiberType: z.string().optional(),
    helixFactorPct: z.number().min(0).max(5).optional(),
    helixTolPct: z.number().min(0).max(2).optional(),
    sagPct: z.number().min(0).max(5).optional(),
    markTolPct: z.number().min(0).max(5).optional(),
    groupIndex: gi.optional(),
    ifcFt: z.number().min(0).optional(),
    entranceCoilFt: z.number().min(0).optional(),
  }).optional(),
});

export const VetroMappingSchema = z.strictObject({
  version: z.literal(1),
  fake: z.boolean().optional(),                             // true = a test double; refused unless allowFake
  label: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),     // sent with every request (auth goes here)
  http: z.strictObject({
    timeoutMs: z.number().int().min(100).max(120000).optional(),
    retries: z.number().int().min(0).max(5).optional(),
    retryBaseMs: z.number().int().min(0).max(30000).optional(),
    maxPages: z.number().int().min(1).max(1000).optional(),
    maxResponseBytes: z.number().int().min(1024).max(200 * 1024 * 1024).optional(),
    minIntervalMs: z.number().int().min(0).max(60000).optional(),
  }).optional(),
  operations: z.strictObject({
    listRoutes: ListOpSchema,
    getRoute: GetRouteOpSchema,
    findRoutes: ListOpSchema.optional(),
  }),
});
export type VetroMapping = z.infer<typeof VetroMappingSchema>;

const ALLOWED_VARS = new Set(['token', 'id', 'query', 'page', 'offset', 'limit', 'cursor', 'cableId', 'fiberId', 'locationA', 'locationB', 'text']);

/** Every string in the mapping still holding "<from tenant docs>", by path. */
export function placeholdersIn(x: unknown, path = ''): string[] {
  if (typeof x === 'string') return x.includes(PLACEHOLDER) ? [path || '(root)'] : [];
  if (Array.isArray(x)) return x.flatMap((v, i) => placeholdersIn(v, `${path}[${i}]`));
  if (x && typeof x === 'object') return Object.entries(x).flatMap(([k, v]) => placeholdersIn(v, path ? `${path}.${k}` : k));
  return [];
}

/** Structural checks the schema cannot express: placeholder names, where {{token}} may appear, relative paths. */
export function checkMapping(m: VetroMapping): string[] {
  const errs: string[] = [];
  const scan = (s: string, where: string, tokenOk: boolean) => {
    for (const mm of s.matchAll(/\{\{\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}/g)) {
      const v = mm[1];
      if (v === 'token' && !tokenOk) errs.push(`${where}: {{token}} may only be used in headers or query values`);
      else if (!ALLOWED_VARS.has(v) && !/^vars\.[A-Za-z][A-Za-z0-9_]*$/.test(v)) errs.push(`${where}: unknown placeholder {{${v}}}`);
    }
  };
  const req = (r: z.infer<typeof RequestSchema>, where: string) => {
    if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(r.path)) errs.push(`${where}.path must be relative to VETRO_BASE_URL (no scheme or host)`);
    scan(r.path, `${where}.path`, false);
    for (const [k, v] of Object.entries(r.query ?? {})) scan(v, `${where}.query.${k}`, true);
    for (const [k, v] of Object.entries(r.headers ?? {})) scan(v, `${where}.headers.${k}`, true);
    if (r.body !== undefined) scan(JSON.stringify(r.body), `${where}.body`, false);
  };
  for (const [k, v] of Object.entries(m.headers ?? {})) scan(v, `headers.${k}`, true);
  const ops = m.operations;
  req(ops.listRoutes.request, 'operations.listRoutes.request');
  if (ops.findRoutes) req(ops.findRoutes.request, 'operations.findRoutes.request');
  req(ops.getRoute.cable.request, 'operations.getRoute.cable.request');
  req(ops.getRoute.structures.request, 'operations.getRoute.structures.request');
  if (ops.getRoute.slack) req(ops.getRoute.slack.request, 'operations.getRoute.slack.request');
  if (ops.getRoute.splices) req(ops.getRoute.splices.request, 'operations.getRoute.splices.request');
  return errs;
}

/** Replace every leaf value (except `version`) with the placeholder. */
function placeholderLeaves(x: unknown, key = ''): unknown {
  if (key === 'version') return x;
  if (Array.isArray(x)) return x.map((v) => placeholderLeaves(v));
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, placeholderLeaves(v, k)]));
  return typeof x === 'string' && x.includes('{{') ? x.replace(/^[^{]*/, `${PLACEHOLDER} `).trim() : PLACEHOLDER;
}

/**
 * A skeleton mapping: every value is "<from tenant docs>" (templated values keep their placeholder, e.g.
 * "<from tenant docs> {{token}}"). docs/vetro-adapter.md explains each key and the allowed values.
 */
export const VETRO_MAPPING_SKELETON = placeholderLeaves({
  version: 1,
  label: 'x',
  headers: { [PLACEHOLDER]: 'x {{token}}' },
  http: { timeoutMs: 0, retries: 0, retryBaseMs: 0, maxPages: 0, maxResponseBytes: 0, minIntervalMs: 0 },
  operations: {
    listRoutes: {
      request: { method: 'x', path: 'x', query: { [PLACEHOLDER]: 'x {{query}}' } },
      pagination: { style: 'x', pageParam: 'x', sizeParam: 'x', pageSize: 0, firstPage: 0 },
      items: 'x',
      fields: { id: 'x', name: 'x', cableName: 'x', aEnd: 'x', bEnd: 'x', lengthFt: { path: 'x', units: 'x' }, structures: 'x' },
    },
    findRoutes: {
      request: { method: 'x', path: 'x', query: { [PLACEHOLDER]: 'x {{cableId}}' } },
      pagination: { style: 'x' },
      items: 'x',
      fields: { id: 'x', name: 'x', cableName: 'x', aEnd: 'x', bEnd: 'x' },
    },
    getRoute: {
      cable: {
        request: { method: 'x', path: 'x {{id}}' },
        root: 'x',
        vars: { cableKey: 'x' },
        fields: {
          name: 'x', routeName: 'x', fiberType: 'x', count: 'x', spec: 'x', helixFactorPct: 'x', sagPct: 'x',
          groupIndex1310: 'x', groupIndex1550: 'x', aEndName: 'x', bEndName: 'x', aEndStructureId: 'x', ifcFt: 'x', entranceCoilFt: 'x', geometry: 'x',
        },
      },
      structures: {
        request: { method: 'x', path: 'x {{vars.cableKey}}' },
        pagination: { style: 'x' },
        items: 'x',
        fields: { id: 'x', kind: 'x', label: 'x', sequence: 'x', spanFt: { path: 'x', units: 'x' }, spanType: 'x', riserFt: 'x', slackFt: 'x', mark: 'x', markOut: 'x', patch: 'x', geometry: 'x' },
        kindMap: { [PLACEHOLDER]: 'x' },
        spanTypeMap: { [PLACEHOLDER]: 'x' },
        spanRef: 'x',
      },
      slack: {
        request: { method: 'x', path: 'x {{vars.cableKey}}' },
        items: 'x',
        fields: { structureRef: 'x', lengthFt: { path: 'x', units: 'x' }, geometry: 'x' },
        attach: { by: 'x', maxDistanceFt: 0 },
      },
      splices: {
        request: { method: 'x', path: 'x {{vars.cableKey}}' },
        items: 'x',
        fields: { structureRef: 'x', id: 'x', coilFtTotal: 'x', coilFtEachSide: 'x', reelAfter: 'x', markStart: 'x', markDir: 'x', fiberTypeAfter: 'x', geometry: 'x' },
        attach: { by: 'x', maxDistanceFt: 0 },
      },
      order: 'x',
      maxOffsetFt: 0,
      defaults: { fiberType: 'x', helixFactorPct: 0, helixTolPct: 0, sagPct: 0, markTolPct: 0, groupIndex: { 1310: 0, 1550: 0 }, ifcFt: 0, entranceCoilFt: 0 },
    },
  },
}) as Record<string, unknown>;

// ───────────────────────────── the provider ─────────────────────────────

const SummarySchema = z.strictObject({
  id: z.string().regex(/^vetro:[A-Za-z0-9_.:-]{1,200}$/).refine((v) => isSafeId(v.slice(6)), 'unsafe id'),
  name: z.string().min(1).max(300),
  provider: z.literal('vetro'),
  aEnd: z.string().max(300),
  bEnd: z.string().max(300),
  lengthFt: z.number().min(0),
  structures: z.number().int().min(0),
  cableName: z.string().max(300),
});

export interface VetroProviderOptions {
  env?: NodeJS.ProcessEnv;
  mapping?: unknown;                  // a mapping object instead of VETRO_MAPPING (tests)
  allowFake?: boolean;                // accept a mapping with fake: true (tests only)
  fetchImpl?: typeof fetch;
  log?: (level: 'debug' | 'warn', msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

interface Vars { [k: string]: string | number | undefined | Record<string, string>; vars?: Record<string, string> }

export class VetroProvider implements PlantProvider {
  readonly name = 'vetro';
  readonly ready: boolean;
  readonly status: string;
  private readonly base: URL | null = null;
  private readonly token: string = '';
  private readonly mapping: VetroMapping | null = null;
  private readonly opts: VetroProviderOptions;
  private lastRequestAt = 0;

  constructor(opts: VetroProviderOptions = {}) {
    this.opts = opts;
    const env = opts.env ?? process.env;
    const missing: string[] = [];
    const problems: string[] = [];
    const baseRaw = (env.VETRO_BASE_URL ?? '').trim();
    if (!baseRaw) missing.push('VETRO_BASE_URL');
    else {
      try {
        const u = new URL(baseRaw);
        const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname);
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (local || /^true$/i.test(env.VETRO_ALLOW_HTTP ?? '')))) problems.push('VETRO_BASE_URL must be https (http only for localhost or with VETRO_ALLOW_HTTP=true)');
        else if (u.username || u.password) problems.push('VETRO_BASE_URL must not carry credentials; use VETRO_TOKEN');
        else this.base = u;
      } catch {
        problems.push('VETRO_BASE_URL is not a URL');
      }
    }
    let token = (env.VETRO_TOKEN ?? '').trim();
    if (!token && env.VETRO_TOKEN_FILE) {
      try {
        token = readFileSync(env.VETRO_TOKEN_FILE, 'utf8').trim();
        if (!token) problems.push('VETRO_TOKEN_FILE is empty');
      } catch {
        problems.push('VETRO_TOKEN_FILE cannot be read');
      }
    }
    if (!token && !env.VETRO_TOKEN_FILE) missing.push('VETRO_TOKEN (or VETRO_TOKEN_FILE)');
    this.token = token;
    let rawMapping: unknown = opts.mapping;
    if (rawMapping === undefined) {
      const mp = (env.VETRO_MAPPING ?? '').trim();
      if (!mp) missing.push('VETRO_MAPPING');
      else if (!existsSync(mp)) problems.push(`VETRO_MAPPING file ${mp} does not exist`);
      else {
        try {
          rawMapping = JSON.parse(readFileSync(mp, 'utf8'));
        } catch (e) {
          problems.push(`VETRO_MAPPING is not valid JSON (${(e as Error).message.slice(0, 80)})`);
        }
      }
    }
    if (rawMapping !== undefined) {
      const ph = placeholdersIn(rawMapping);
      if (ph.length) problems.push(`the mapping still has "${PLACEHOLDER}" values (${ph.length}), e.g. ${ph.slice(0, 3).join(', ')}; fill them from the tenant API docs`);
      else {
        const p = VetroMappingSchema.safeParse(rawMapping);
        if (!p.success) problems.push(`the mapping does not validate: ${p.error.issues.slice(0, 4).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
        else {
          const extra = checkMapping(p.data);
          if (extra.length) problems.push(`the mapping does not validate: ${extra.slice(0, 4).join('; ')}`);
          else if (p.data.fake && !opts.allowFake) problems.push('the mapping is marked fake (a test double); it is refused outside tests');
          else this.mapping = p.data;
        }
      }
    }
    const allProblems = [...problems].map((s) => redact(s, [token]));
    this.ready = !missing.length && !allProblems.length && !!this.base && !!this.token && !!this.mapping;
    if (this.ready) {
      this.status = `VETRO ready: ${this.base!.origin}${this.base!.pathname.replace(/\/$/, '')} with mapping ${this.mapping!.label ? `"${this.mapping!.label}"` : 'v1'}${this.mapping!.fake ? ' (FAKE mapping, tests only)' : ''}.`;
    } else {
      const parts: string[] = [];
      if (missing.length) parts.push(`not configured: set ${missing.join(', ')}`);
      if (allProblems.length) parts.push(allProblems.join('; '));
      this.status = `VETRO unavailable: ${parts.join('; ')}. For the VETRO v3 Integrations API set only VETRO_TOKEN (or VETRO_TOKEN_FILE) and VETRO_TOKEN_CLASS; the declarative mapping adapter (VETRO_BASE_URL + VETRO_TOKEN + VETRO_MAPPING) is for other tenants or APIs and ships with no endpoints of its own. See docs/vetro-adapter.md.`;
    }
  }

  private notReady(): never {
    throw new Error(this.status);
  }

  private http(): HttpOptions {
    const h = this.mapping?.http ?? {};
    return {
      timeoutMs: h.timeoutMs ?? 15000,
      retries: h.retries ?? 2,
      retryBaseMs: h.retryBaseMs ?? 500,
      retryMaxMs: 10000,
      maxBytes: h.maxResponseBytes ?? 20 * 1024 * 1024,
      secrets: [this.token],
      log: this.opts.log ? (lvl, msg) => this.opts.log!(lvl, redact(msg, [this.token])) : undefined,
      fetchImpl: this.opts.fetchImpl,
      sleep: this.opts.sleep,
    };
  }

  private render(tpl: string, vars: Vars, mode: 'path' | 'raw'): string {
    return tpl.replace(/\{\{\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}/g, (_, name: string) => {
      let v: unknown;
      if (name === 'token') v = this.token;
      else if (name.startsWith('vars.')) v = vars.vars?.[name.slice(5)];
      else v = vars[name];
      const s = v === undefined || v === null ? '' : String(v);
      if (mode !== 'path') return s;
      if (!isSafeId(s)) throw new UnsafeIdError(`unsafe value for {{${name}}} in a request path (allowed: letters, digits, _ . : -; not "." or ".."); refused`);
      return encodePathSegment(s);
    });
  }

  private renderBody(b: unknown, vars: Vars): unknown {
    if (typeof b === 'string') return this.render(b, vars, 'raw');
    if (Array.isArray(b)) return b.map((x) => this.renderBody(x, vars));
    if (b && typeof b === 'object') return Object.fromEntries(Object.entries(b).map(([k, v]) => [k, this.renderBody(v, vars)]));
    return b;
  }

  private buildUrl(req: z.infer<typeof RequestSchema>, vars: Vars, extraQuery: Record<string, string>): URL {
    const base = this.base!;
    const path = this.render(req.path, vars, 'path');
    if (path.split('/').some((seg) => seg === '.' || seg === '..' || /%2e%2e|%2f|%5c/i.test(seg))) throw new UnsafeIdError('request path has a dot segment or an encoded slash; refused');
    const u = new URL(base.toString());
    u.pathname = `${base.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
    u.search = '';
    for (const [k, v] of Object.entries(req.query ?? {})) {
      const val = this.render(v, vars, 'raw');
      if (val !== '') u.searchParams.set(this.render(k, vars, 'raw'), val);
    }
    for (const [k, v] of Object.entries(extraQuery)) u.searchParams.set(k, v);
    if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname.replace(/\/+$/, ''))) throw new Error('request path escapes VETRO_BASE_URL');
    return u;
  }

  private async send(url: URL, req: z.infer<typeof RequestSchema>, vars: Vars): Promise<unknown> {
    const minGap = this.mapping?.http?.minIntervalMs ?? 250;
    const wait = this.lastRequestAt + minGap - Date.now();
    if (wait > 0) await (this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(wait);
    this.lastRequestAt = Date.now();
    const headers: Record<string, string> = { accept: 'application/json' };
    for (const [k, v] of Object.entries(this.mapping?.headers ?? {})) headers[k] = this.render(v, vars, 'raw');
    for (const [k, v] of Object.entries(req.headers ?? {})) headers[k] = this.render(v, vars, 'raw');
    const method = req.method ?? 'GET';
    let body: string | undefined;
    if (method === 'POST' && req.body !== undefined) {
      body = JSON.stringify(this.renderBody(req.body, vars));
      headers['content-type'] = 'application/json';
    }
    const res = await requestJson(url, { method, headers, body }, this.http());
    return res.body;
  }

  /** Fetch every page of a collection operation; returns the items. */
  private async collect(op: { request: z.infer<typeof RequestSchema>; pagination?: z.infer<typeof PaginationSchema>; items: string; maxPages?: number }, vars: Vars): Promise<unknown[]> {
    const pg = op.pagination ?? { style: 'none' as const };
    const maxPages = Math.min(op.maxPages ?? this.mapping?.http?.maxPages ?? 50, this.mapping?.http?.maxPages ?? 1000);
    const items: unknown[] = [];
    let page = pg.style === 'page' ? pg.firstPage ?? 1 : 0;
    let offset = 0;
    let cursor: string | undefined;
    let nextUrl: URL | null = null;
    for (let n = 0; n < maxPages; n++) {
      const extra: Record<string, string> = {};
      const v: Vars = { ...vars };
      if (pg.style === 'page') {
        extra[pg.pageParam] = String(page);
        if (pg.sizeParam && pg.pageSize) extra[pg.sizeParam] = String(pg.pageSize);
        v.page = page;
        v.limit = pg.pageSize;
      } else if (pg.style === 'offset') {
        extra[pg.offsetParam] = String(offset);
        extra[pg.limitParam] = String(pg.pageSize);
        v.offset = offset;
        v.limit = pg.pageSize;
      } else if (pg.style === 'cursor') {
        if (cursor) extra[pg.cursorParam] = cursor;
        if (pg.sizeParam && pg.pageSize) extra[pg.sizeParam] = String(pg.pageSize);
        v.cursor = cursor;
      }
      const url = nextUrl ?? this.buildUrl(op.request, v, extra);
      const body = await this.send(url, op.request, v);
      const got = selectAll(body, op.items).flatMap((x) => (Array.isArray(x) ? x : [x]));
      items.push(...got);
      if (pg.style === 'none') return items;
      if (pg.style === 'page') {
        if (!got.length || (pg.pageSize && got.length < pg.pageSize)) return items;
        page++;
      } else if (pg.style === 'offset') {
        if (got.length < pg.pageSize) return items;
        offset += pg.pageSize;
      } else if (pg.style === 'cursor') {
        const c = asString(selectOne(body, pg.nextCursor));
        if (!c || c === cursor || !got.length) return items;
        cursor = c;
      } else if (pg.style === 'next-url') {
        const nx = asString(selectOne(body, pg.nextUrl));
        if (!nx || !got.length) return items;
        const u = new URL(nx, this.base!);
        if (u.origin !== this.base!.origin || !u.pathname.startsWith(this.base!.pathname.replace(/\/+$/, ''))) throw new Error('VETRO next-page URL points outside VETRO_BASE_URL; refused');
        nextUrl = u;
      }
    }
    throw new Error(`VETRO: more than ${maxPages} pages; raise http.maxPages or narrow the request`);
  }

  private toSummaries(items: unknown[], op: z.infer<typeof ListOpSchema>): RouteSummary[] {
    const out: RouteSummary[] = [];
    for (const it of items) {
      const f = op.fields;
      const id = asString(resolveField(it, f.id));
      const name = asString(resolveField(it, f.name));
      if (!id || !name || !isSafeId(id)) continue;   // an id we could not safely request is not listed
      const cand = {
        id: `vetro:${id}`,
        name,
        provider: 'vetro' as const,
        aEnd: asString(resolveField(it, f.aEnd)) ?? '',
        bEnd: asString(resolveField(it, f.bEnd)) ?? '',
        lengthFt: asNumber(resolveField(it, f.lengthFt)) ?? 0,
        structures: Math.max(0, Math.round(asNumber(resolveField(it, f.structures)) ?? 0)),
        cableName: asString(resolveField(it, f.cableName)) ?? name,
      };
      const p = SummarySchema.safeParse(cand);
      if (p.success) out.push(p.data);
    }
    return out;
  }

  async listRoutes(query?: string): Promise<RouteSummary[]> {
    if (!this.ready) this.notReady();
    const op = this.mapping!.operations.listRoutes;
    return this.guard('listRoutes', async () => this.toSummaries(await this.collect(op, { query: query ?? '' }), op));
  }

  async findRoutes(hint: RouteHint): Promise<RouteSummary[]> {
    if (!this.ready) this.notReady();
    const ops = this.mapping!.operations;
    const vars: Vars = { cableId: hint.cableId ?? '', fiberId: hint.fiberId ?? '', locationA: hint.locationA ?? '', locationB: hint.locationB ?? '', text: hint.text ?? '', query: hint.cableId ?? hint.text ?? '' };
    const list = await this.guard('findRoutes', async () => ops.findRoutes ? this.toSummaries(await this.collect(ops.findRoutes, vars), ops.findRoutes) : this.toSummaries(await this.collect(ops.listRoutes, vars), ops.listRoutes));
    const out: RouteSummary[] = [];
    for (const s of list) {
      const pseudo = {
        id: s.id, name: s.name, provider: 'vetro', cable: { name: s.cableName, fiberType: '', helixFactorPct: 0 }, insidePlant: { ifcFt: 0 }, structures: [],
        aEnd: { id: s.aEnd, name: s.aEnd }, bEnd: { id: s.bEnd, name: s.bEnd },
      } as unknown as PlantRoute;
      const m = scoreRoute(pseudo, hint);
      if (m.score < 0.05) continue;
      out.push({ ...s, matchScore: m.score, matchWhy: `${m.why} (from the VETRO route list; structures not checked)`, ...(m.suggestDirection ? { suggestDirection: m.suggestDirection } : {}) });
    }
    return out.sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
  }

  async getRoute(id: string): Promise<PlantRoute> {
    if (!this.ready) this.notReady();
    const raw = String(id).trim();
    const key = raw.startsWith('vetro:') ? raw.slice(6) : raw;
    if (!isSafeId(key)) throw new Error(`VETRO getRoute: invalid route id "${raw.slice(0, 60).replace(/[^\x20-\x7e]/g, '?')}" (allowed: vetro: then letters, digits, _ . : -; not "." or "..")`);
    return this.guard('getRoute', () => this.fetchRoute(key));
  }

  private async guard<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const msg = redact((e as Error)?.message ?? String(e), [this.token]);
      const err = new Error(`VETRO ${what}: ${msg}`);
      if (e instanceof HttpError) (err as Error & { status?: number | null }).status = e.status;
      throw err;
    }
  }

  private async fetchRoute(key: string): Promise<PlantRoute> {
    const op = this.mapping!.operations.getRoute;
    const cf = op.cable.fields;
    const d = op.defaults ?? {};
    const warnings: string[] = [];
    const cableBody = await this.send(this.buildUrl(op.cable.request, { id: key }, {}), op.cable.request, { id: key });
    const cable = op.cable.root ? selectOne(cableBody, op.cable.root) : cableBody;
    if (cable === undefined || cable === null) throw new Error(`no cable at "${op.cable.root}" in the response for ${key}`);
    const varsOut: Record<string, string> = {};
    for (const [k, spec] of Object.entries(op.cable.vars ?? {})) {
      const v = asString(resolveField(cable, spec));
      if (v === undefined) throw new Error(`cable response has no value for vars.${k}`);
      varsOut[k] = v;
    }
    const vars: Vars = { id: key, vars: varsOut };
    const num = (spec: FieldSpec | undefined) => asNumber(resolveField(cable, spec));
    const str = (spec: FieldSpec | undefined) => asString(resolveField(cable, spec));

    // structures
    const sOp = op.structures;
    const sItems = await this.collect(sOp, vars);
    const recs: StructureRecord[] = [];
    let unknownKinds = 0;
    for (const it of sItems) {
      const f = sOp.fields;
      const id = asString(resolveField(it, f.id));
      if (!id) continue;
      const rawKind = asString(resolveField(it, f.kind));
      let kind: StructureKind | undefined;
      if (rawKind) {
        const hit = sOp.kindMap && Object.entries(sOp.kindMap).find(([k]) => k.toLowerCase() === rawKind.toLowerCase());
        kind = hit ? hit[1] : StructureKindSchema.safeParse(rawKind.toLowerCase()).success ? (rawKind.toLowerCase() as StructureKind) : undefined;
        if (!kind) unknownKinds++;
      }
      const pt = pointOf(it, f);
      const rec: StructureRecord = { id, kind: kind ?? sOp.defaultKind ?? 'pole', source: { provider: 'vetro', id } };
      if (pt) {
        rec.lon = pt[0];
        rec.lat = pt[1];
      }
      const label = asString(resolveField(it, f.label));
      if (label && label !== id) rec.label = label;
      const seq = asNumber(resolveField(it, f.sequence));
      if (seq !== undefined) rec.sequence = seq;
      const span = asNumber(resolveField(it, f.spanFt));
      if (span !== undefined) rec.spanFt = span;
      const st = asString(resolveField(it, f.spanType));
      if (st) {
        const hit = sOp.spanTypeMap && Object.entries(sOp.spanTypeMap).find(([k]) => k.toLowerCase() === st.toLowerCase());
        if (hit) rec.spanType = hit[1];
        else if (st === 'aerial' || st === 'ug') rec.spanType = st;
      }
      const sc = asNumber(resolveField(it, f.spanCableFt));
      if (sc !== undefined) rec.spanCableFt = sc;
      const riser = asNumber(resolveField(it, f.riserFt));
      if (riser) rec.riserFt = riser;
      const slack = asNumber(resolveField(it, f.slackFt));
      if (slack) rec.slackFt = slack;
      const mk = asNumber(resolveField(it, f.mark));
      if (mk !== undefined) rec.mark = mk;
      const mo = asNumber(resolveField(it, f.markOut));
      if (mo !== undefined) rec.markOut = mo;
      const pa = resolveField(it, f.patch);
      if (pa === true || /^(true|yes|y|1)$/i.test(String(pa ?? ''))) rec.patch = true;
      const note = asString(resolveField(it, f.note));
      if (note) rec.note = note;
      recs.push(rec);
    }
    if (unknownKinds) warnings.push(`${unknownKinds} structure type value${unknownKinds > 1 ? 's' : ''} not in kindMap; used ${sOp.defaultKind ?? 'pole'}.`);

    const attach = (items: unknown[], fields: { structureRef?: FieldSpec; lat?: FieldSpec; lon?: FieldSpec; coordinates?: FieldSpec; geometry?: FieldSpec }, how: z.infer<typeof AttachSchema>, what: string, apply: (rec: StructureRecord, it: unknown) => void) => {
      const maxD = how.maxDistanceFt ?? 100;
      for (const it of items) {
        let rec: StructureRecord | undefined;
        if (how.by === 'structureRef') {
          const ref = asString(resolveField(it, fields.structureRef));
          rec = ref ? recs.find((r) => r.id === ref) : undefined;
          if (!rec) {
            warnings.push(`${what} ${ref ? `for ${ref}` : 'without a structure reference'} does not match a structure on the cable; not attached.`);
            continue;
          }
        } else {
          const pt = pointOf(it, fields);
          if (!pt) {
            warnings.push(`${what} without coordinates; not attached.`);
            continue;
          }
          let best: { r: StructureRecord; d: number } | null = null;
          for (const r of recs) {
            if (typeof r.lat !== 'number' || typeof r.lon !== 'number') continue;
            const dd = haversineFt(pt, [r.lon, r.lat]);
            if (!best || dd < best.d) best = { r, d: dd };
          }
          if (!best || best.d > maxD) {
            warnings.push(`${what} is ${best ? fmt(best.d) : '?'} ft from the nearest structure (limit ${fmt(maxD)} ft); not attached.`);
            continue;
          }
          rec = best.r;
        }
        apply(rec, it);
      }
    };
    if (op.slack) {
      const sl = op.slack;
      attach(await this.collect(sl, vars), sl.fields, sl.attach, 'A slack loop', (rec, it) => {
        const len = asNumber(resolveField(it, sl.fields.lengthFt));
        if (len && len > 0) rec.slackFt = (rec.slackFt ?? 0) + len;
      });
    }
    if (op.splices) {
      const sp = op.splices;
      attach(await this.collect(sp, vars), sp.fields, sp.attach, 'A splice closure', (rec, it) => {
        const sid = asString(resolveField(it, sp.fields.id));
        if (!sid) return;
        if (rec.splice) warnings.push(`${rec.id} has two splice closures (${rec.splice.id}, ${sid}); kept the first.`);
        else {
          const s: NonNullable<RouteStructure['splice']> = { id: sid };
          const each = asNumber(resolveField(it, sp.fields.coilFtEachSide ?? sp.fields.coilFt));
          const total = asNumber(resolveField(it, sp.fields.coilFtTotal));
          if (each !== undefined && total !== undefined) warnings.push(`splice closure ${sid} has both a per-side and a total coil; used the total.`);
          if (total !== undefined) s.coilFtTotal = total;
          else if (each !== undefined) s.coilFtEachSide = each;
          const reel = asString(resolveField(it, sp.fields.reelAfter));
          if (reel) s.reelAfter = reel;
          const ms = asNumber(resolveField(it, sp.fields.markStart));
          if (ms !== undefined) s.markStart = ms;
          const md = resolveField(it, sp.fields.markDir);
          if (md !== undefined && md !== null) s.markDir = Number(md) < 0 ? -1 : 1;
          const fta = asString(resolveField(it, sp.fields.fiberTypeAfter));
          if (fta) s.fiberTypeAfter = fta;
          const note = asString(resolveField(it, sp.fields.note));
          if (note) s.note = note;
          rec.splice = s;
        }
      });
    }

    const geom = cf.geometry ? resolveField(cable, cf.geometry) : undefined;
    const line = geom ? lineCoords(geom) ?? (Array.isArray(geom) ? lineCoords({ type: 'LineString', coordinates: geom }) : null) : null;
    const aEndId = str(cf.aEndStructureId);
    const asm = assembleStructures(recs, { order: op.order, line, maxOffsetFt: op.maxOffsetFt, aEndId, spanRef: sOp.spanRef });
    warnings.push(...asm.warnings);
    const S = asm.structures;
    const giRec: Record<string, number> = { ...(d.groupIndex ?? {}) };
    for (const [lam, spec] of [[1310, cf.groupIndex1310], [1550, cf.groupIndex1550], [1625, cf.groupIndex1625], [1650, cf.groupIndex1650]] as const) {
      const v = num(spec);
      if (v !== undefined) giRec[String(lam)] = v;
    }
    const helix = num(cf.helixFactorPct) ?? d.helixFactorPct;
    if (helix === undefined) throw new Error('no helix factor: the tenant data has none and the mapping gives no defaults.helixFactorPct (take it from the cable data sheet)');
    const cableName = str(cf.name) ?? key;
    const route = {
      id: `vetro:${key}`,
      name: str(cf.routeName) ?? cableName,
      provider: 'vetro' as const,
      sourceIds: { vetro: key },
      cable: {
        name: cableName,
        fiberType: str(cf.fiberType) ?? d.fiberType ?? 'unknown',
        ...(num(cf.count) !== undefined ? { count: Math.round(num(cf.count)!) } : {}),
        helixFactorPct: helix,
        ...(d.helixTolPct !== undefined ? { helixTolPct: d.helixTolPct } : {}),
        ...((num(cf.sagPct) ?? d.sagPct) !== undefined ? { sagPct: num(cf.sagPct) ?? d.sagPct } : {}),
        ...(d.markTolPct !== undefined ? { markTolPct: d.markTolPct } : {}),
        ...(Object.keys(giRec).length ? { groupIndex: giRec } : {}),
        ...(str(cf.spec) ? { spec: str(cf.spec) } : {}),
      },
      insidePlant: { ifcFt: num(cf.ifcFt) ?? d.ifcFt ?? 0, ...((num(cf.entranceCoilFt) ?? d.entranceCoilFt) !== undefined ? { entranceCoilFt: num(cf.entranceCoilFt) ?? d.entranceCoilFt } : {}) },
      structures: S,
      aEnd: { id: S[0].id, name: str(cf.aEndName) ?? S[0].label ?? S[0].id },
      bEnd: { id: S[S.length - 1].id, name: str(cf.bEndName) ?? S[S.length - 1].label ?? S[S.length - 1].id },
      meta: { importedFrom: 'vetro', orderedBy: asm.orderedBy, importWarnings: warnings, mapping: this.mapping!.label ?? 'v1' },
    };
    return validateRoute(route, `VETRO route ${key}`);
  }
}

function pointOf(it: unknown, f: { lat?: FieldSpec; lon?: FieldSpec; coordinates?: FieldSpec; geometry?: FieldSpec }): [number, number] | null {
  const lat = asNumber(resolveField(it, f.lat));
  const lon = asNumber(resolveField(it, f.lon));
  if (lat !== undefined && lon !== undefined) return [lon, lat];
  if (f.coordinates) {
    const c = resolveField(it, f.coordinates);
    if (Array.isArray(c) && Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]))) return [Number(c[0]), Number(c[1])];
  }
  if (f.geometry) return pointCoords(resolveField(it, f.geometry));
  return null;
}
