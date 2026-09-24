/**
 * VETRO FiberMap Integrations API v3: the live provider. Owner: locate agent.
 *
 * Endpoints, auth, units and rate limits come from the tenant's Developer Portal, summarized in
 * docs/vetro-api-notes.md. This client calls ONLY the read endpoints listed there (V3_ALLOWED) and
 * refuses anything else before a request is sent: no write endpoint, no export, no provisioning.
 *
 *   VETRO_TOKEN / VETRO_TOKEN_FILE   the API token, sent in the `token` header (never in a URL, never logged)
 *   VETRO_BASE_URL                   default https://api.vetro.io (the documented US server)
 *   VETRO_TOKEN_CLASS                personal (10 requests / 10 s, default) or integration (200 / 10 s)
 *   VETRO_SNAP_FT                    structures within this distance of the cable line are on it (default 25)
 *   VETRO_ATTRS                      JSON {slackLength, markIn, markOut, fiberCount, cableType, placement, pointType, closureCoil, label}
 *   VETRO_DEFAULTS                   JSON values VETRO does not store (helix, IFC, entrance coil, risers, group index...)
 *   VETRO_ROUTE_OVERRIDES            path to a JSON file of per-cable values, keyed by cable ID or vetro_id
 *   VETRO_PLAN_IDS                   extra plan ids to search for structures (comma separated), besides the cable's plan
 *   VETRO_LAYERS                     JSON {role: [layer ids]} when a role is not found by feature_type (bsx vetro layers)
 *   VETRO_PAGE_LIMIT / VETRO_MAX_PAGES / VETRO_TIMEOUT_MS / VETRO_MAX_RESPONSE_MB
 *
 * Route ids: vetro:<cable vetro_id> (A = the cable's start point), vetro:<vetro_id>:rev (B to A), and
 * vetro:path:<id1>,<id2>,... (cables joined at shared end / start points, one PlantRoute with a cable
 * section per cable). Nothing VETRO does not return is inferred silently: every attribute choice,
 * default and assumption is listed in route.meta.vetro and as a warning.
 */
import { readFileSync } from 'node:fs';
import type { CableSpec, PlantProvider, PlantRoute, RouteHint, RouteStructure, RouteSummary, StructureKind } from '../../contract.js';
import { haversineFt, lineCoords, pointCoords, polyline, project, type Polyline } from '../geo.js';
import { redact, requestJson, type HttpOptions } from '../http.js';
import { scoreRoute, tokens as textTokens } from '../match.js';
import { validateRoute } from '../schema.js';
import { fmt, round } from '../fiber.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

// ───────────────────────────── allowlist (docs/vetro-api-notes.md) ─────────────────────────────

export const V3_ALLOWED: ReadonlyArray<readonly ['GET' | 'POST', string]> = [
  ['GET', '/v3/settings'],
  ['GET', '/v3/layers'],
  ['GET', '/v3/plans'],
  ['GET', '/v3/features/query'],
  ['GET', '/v3/features/templates/material/{ids}'],
  ['POST', '/v3/network/circuit_details'],
  ['POST', '/v3/network/circuit_data'],
  ['POST', '/v3/network/terminals'],
];

/** The only path parameter used: template ids, one or several separated by commas (API reference). */
const PATH_PARAMS: Record<string, RegExp> = { '{ids}': /^\d{1,10}(,\d{1,10}){0,49}$/ };

export class VetroNotAllowedError extends Error {
  constructor(method: string, path: string) {
    super(`${method} ${path} is not on the VETRO v3 allowlist (read endpoints from docs/vetro-api-notes.md only); not sent`);
    this.name = 'VetroNotAllowedError';
  }
}

function pathMatches(template: string, path: string): boolean {
  const t = template.split('/');
  const p = path.split('/');
  return t.length === p.length && t.every((seg, i) => (PATH_PARAMS[seg] ? PATH_PARAMS[seg].test(p[i]) : seg === p[i]));
}

export function assertAllowed(method: string, path: string): void {
  const m = String(method).toUpperCase();
  if (!V3_ALLOWED.some(([am, ap]) => am === m && pathMatches(ap, String(path)))) throw new VetroNotAllowedError(m, path);
}

// ───────────────────────────── rate limiting ─────────────────────────────

export type TokenClass = 'personal' | 'integration';
export const RATE: Record<TokenClass, { max: number; windowMs: number }> = {
  personal: { max: 10, windowMs: 10_000 },
  integration: { max: 200, windowMs: 10_000 },
};

/** Sliding-window limiter: at most `max` requests in any `windowMs`. */
export class RateLimiter {
  private stamps: number[] = [];
  constructor(readonly max: number, readonly windowMs: number, private readonly now: () => number, private readonly sleep: (ms: number) => Promise<void>) {}
  async acquire(): Promise<number> {
    let waited = 0;
    for (;;) {
      const t = this.now();
      this.stamps = this.stamps.filter((s) => s > t - this.windowMs);
      if (this.stamps.length < this.max) {
        this.stamps.push(t);
        return waited;
      }
      const w = this.stamps[0] + this.windowMs - t + 1;
      waited += w;
      await this.sleep(w);
    }
  }
}

// ───────────────────────────── configuration ─────────────────────────────

export interface AttrMap {
  slackLength?: string;
  markIn?: string;
  markOut?: string;
  fiberCount?: string;
  cableType?: string;
  placement?: string;
  pointType?: string;
  closureCoil?: string;
  label?: string;
}
const ATTR_KEYS: Array<keyof AttrMap> = ['slackLength', 'markIn', 'markOut', 'fiberCount', 'cableType', 'placement', 'pointType', 'closureCoil', 'label'];

/** Values VETRO does not store. Built-in fallbacks are used (and warned) when neither these nor an override give one. */
export interface V3Defaults {
  helixFactorPct?: number;
  helixTolPct?: number;
  sagPct?: number;
  fiberType?: string;
  groupIndex?: Record<string, number>;
  ifcFt?: number;
  entranceCoilFt?: number;
  bIfcFt?: number;
  bEntranceCoilFt?: number;
  riserFt?: number;             // at each pole where the placement changes (aerial to UG)
  spliceCoilFtTotal?: number;   // total coil stored at a splice closure
  slackFt?: number;             // a slack loop with no length recorded
  markTolPct?: number;
}
export interface V3Override extends V3Defaults {
  /** Per structure (by its VETRO ID property): as-built facts VETRO does not hold. */
  structures?: Record<string, {
    riserFt?: number; slackFt?: number; spliceCoilFtTotal?: number; kind?: StructureKind; spanType?: 'aerial' | 'ug'; mark?: number; markOut?: number;
    patch?: boolean;                                  // a patch / connector point (cabinet panel)
    reelAfter?: string;                               // a new reel starts at this splice closure
    fiberTypeAfter?: string;                          // the fiber changes type at this splice (A to B sense)
    groupIndexAfter?: Record<string, number>;         // its group index by wavelength
  }>;
}

const BUILT_IN: Required<Pick<V3Defaults, 'helixFactorPct' | 'sagPct' | 'fiberType' | 'ifcFt' | 'entranceCoilFt' | 'riserFt' | 'spliceCoilFtTotal' | 'slackFt'>> = {
  helixFactorPct: 1.5, sagPct: 0.15, fiberType: 'G652D', ifcFt: 0, entranceCoilFt: 0, riserFt: 0, spliceCoilFtTotal: 0, slackFt: 0,
};

export interface V3Config {
  baseUrl: URL;
  token: string;
  tokenClass: TokenClass;
  snapFt: number;
  pageLimit: number;
  maxPages: number;
  timeoutMs: number;
  maxBytes: number;
  attrs: AttrMap;
  defaults: V3Defaults;
  overrides: Record<string, V3Override>;
  extraPlanIds: number[];
  layers: Partial<Record<Role, number[]>>;
}

function jsonEnv(env: NodeJS.ProcessEnv, key: string, problems: string[]): any {
  const v = (env[key] ?? '').trim();
  if (!v) return undefined;
  try {
    const x = JSON.parse(v);
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error('not an object');
    return x;
  } catch (e) {
    problems.push(`${key} is not a JSON object (${(e as Error).message.slice(0, 60)})`);
    return undefined;
  }
}

function numEnv(env: NodeJS.ProcessEnv, key: string, dflt: number, lo: number, hi: number, problems: string[]): number {
  const v = (env[key] ?? '').trim();
  if (!v) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < lo || n > hi) {
    problems.push(`${key} must be a number from ${lo} to ${hi}`);
    return dflt;
  }
  return n;
}

export function v3ConfigFromEnv(env: NodeJS.ProcessEnv): { config: V3Config | null; problems: string[]; missing: string[] } {
  const problems: string[] = [];
  const missing: string[] = [];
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
  let baseUrl: URL | null = null;
  const rawBase = (env.VETRO_BASE_URL ?? '').trim() || 'https://api.vetro.io';
  try {
    const u = new URL(rawBase);
    const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (local || /^true$/i.test(env.VETRO_ALLOW_HTTP ?? '')))) problems.push('VETRO_BASE_URL must be https (http only for localhost or with VETRO_ALLOW_HTTP=true)');
    else if (u.username || u.password || u.search) problems.push('VETRO_BASE_URL must not carry credentials or a query string');
    else baseUrl = u;
  } catch {
    problems.push('VETRO_BASE_URL is not a URL');
  }
  const cls = (env.VETRO_TOKEN_CLASS ?? 'personal').trim().toLowerCase();
  if (cls !== 'personal' && cls !== 'integration') problems.push('VETRO_TOKEN_CLASS must be personal or integration');
  const attrsRaw = jsonEnv(env, 'VETRO_ATTRS', problems) ?? {};
  const attrs: AttrMap = {};
  for (const [k, v] of Object.entries(attrsRaw)) {
    if (!ATTR_KEYS.includes(k as keyof AttrMap)) problems.push(`VETRO_ATTRS key "${k}" is not one of ${ATTR_KEYS.join(', ')}`);
    else if (typeof v !== 'string' || !v) problems.push(`VETRO_ATTRS.${k} must be an attribute name`);
    else attrs[k as keyof AttrMap] = v;
  }
  const defaults: V3Defaults = jsonEnv(env, 'VETRO_DEFAULTS', problems) ?? {};
  let overrides: Record<string, V3Override> = {};
  if (env.VETRO_ROUTE_OVERRIDES) {
    try {
      overrides = JSON.parse(readFileSync(env.VETRO_ROUTE_OVERRIDES, 'utf8'));
      if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('not an object keyed by cable');
    } catch (e) {
      problems.push(`VETRO_ROUTE_OVERRIDES cannot be read (${(e as Error).message.slice(0, 60)})`);
      overrides = {};
    }
  }
  const layersRaw = jsonEnv(env, 'VETRO_LAYERS', problems) ?? {};
  const layers: Partial<Record<Role, number[]>> = {};
  for (const [k, v] of Object.entries(layersRaw)) {
    const ids = Array.isArray(v) ? v : [v];
    if (!(ROLES as string[]).includes(k)) problems.push(`VETRO_LAYERS key "${k}" is not one of ${ROLES.join(', ')}`);
    else if (!ids.length || !ids.every((x) => Number.isInteger(x) && (x as number) >= 0)) problems.push(`VETRO_LAYERS.${k} must be a layer id or a list of layer ids`);
    else layers[k as Role] = ids as number[];
  }
  const extraPlanIds = (env.VETRO_PLAN_IDS ?? '').split(',').map((x) => x.trim()).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const config: V3Config | null = token && baseUrl && !problems.length ? {
    baseUrl, token, tokenClass: cls as TokenClass,
    snapFt: numEnv(env, 'VETRO_SNAP_FT', 25, 1, 500, problems),
    pageLimit: Math.round(numEnv(env, 'VETRO_PAGE_LIMIT', 5000, 1, 50000, problems)),
    maxPages: Math.round(numEnv(env, 'VETRO_MAX_PAGES', 100, 1, 10000, problems)),
    timeoutMs: Math.round(numEnv(env, 'VETRO_TIMEOUT_MS', 60000, 500, 600000, problems)),
    maxBytes: Math.round(numEnv(env, 'VETRO_MAX_RESPONSE_MB', 64, 1, 512, problems) * 1024 * 1024),
    attrs, defaults, overrides, extraPlanIds, layers,
  } : null;
  return { config: problems.length ? null : config, problems: problems.map((p) => redact(p, [token])), missing };
}

// ───────────────────────────── client ─────────────────────────────

export interface ClientOptions {
  fetchImpl?: typeof fetch;
  log?: (level: 'debug' | 'warn', msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

type QueryValue = string | number | boolean | Array<string | number> | undefined;

export class VetroV3Client {
  readonly limiter: RateLimiter;
  private cache = new Map<string, { at: number; data: unknown }>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(readonly cfg: V3Config, private readonly o: ClientOptions = {}) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    const r = RATE[cfg.tokenClass];
    this.limiter = new RateLimiter(r.max, r.windowMs, this.now, this.sleep);
  }

  private http(): HttpOptions {
    return {
      timeoutMs: this.cfg.timeoutMs, retries: 3, retryBaseMs: 500, retryMaxMs: 60_000, maxBytes: this.cfg.maxBytes,
      secrets: [this.cfg.token], fetchImpl: this.o.fetchImpl, sleep: this.sleep, random: this.o.random,
      log: this.o.log ? (lvl, msg) => this.o.log!(lvl, redact(msg, [this.cfg.token])) : undefined,
      beforeAttempt: async () => {
        await this.limiter.acquire();
      },
    };
  }

  /** Form-style query: arrays comma separated and percent-encoded (`plan_ids=1%2C2`), as in the API reference examples. */
  static query(q: Record<string, QueryValue>): string {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(q)) {
      if (v === undefined || (Array.isArray(v) && !v.length)) continue;
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(Array.isArray(v) ? v.map(String).join(',') : String(v))}`);
    }
    return parts.join('&');
  }

  private url(path: string, q?: Record<string, QueryValue>): URL {
    const u = new URL(this.cfg.baseUrl.toString());
    u.pathname = `${this.cfg.baseUrl.pathname.replace(/\/+$/, '')}${path}`;
    u.search = q ? VetroV3Client.query(q) : '';
    return u;
  }

  async request(method: 'GET' | 'POST', path: string, q?: Record<string, QueryValue>, body?: unknown): Promise<unknown> {
    assertAllowed(method, path);                      // before anything is built or sent
    if (q && Object.keys(q).some((k) => k.toLowerCase() === 'token')) throw new Error('the VETRO token is never sent in a URL');
    const headers: Record<string, string> = { accept: 'application/json', token: this.cfg.token };
    if (method === 'POST') headers['content-type'] = 'application/json';
    try {
      const res = await requestJson(this.url(path, q), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, this.http());
      return res.body;
    } catch (e) {
      throw new Error(redact(`VETRO ${method} ${path}: ${(e as Error).message}`, [this.cfg.token]));
    }
  }

  private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttlMs) return hit.data as T;
    const data = await fn();
    this.cache.set(key, { at: this.now(), data });
    return data;
  }

  clearCache(): void {
    this.cache.clear();
  }

  /** Drop every cached feature page (layers and plans stay: feature events do not change them). */
  invalidateFeatures(): number {
    let n = 0;
    for (const k of [...this.cache.keys()]) {
      if (k.startsWith('features?')) {
        this.cache.delete(k);
        n++;
      }
    }
    return n;
  }

  settings(): Promise<any> {
    return this.request('GET', '/v3/settings');
  }

  layers(): Promise<V3Layer[]> {
    return this.cached('layers', 3_600_000, async () => {
      const b: any = await this.request('GET', '/v3/layers');
      const arr = Array.isArray(b?.layers) ? b.layers : Array.isArray(b) ? b : [];
      return arr.map((l: any) => ({ id: Number(l.id), label: String(l.label ?? l.id), featureType: String(l.feature_type ?? ''), geomType: l.geom_type ?? null, attributes: l.available_attributes && typeof l.available_attributes === 'object' ? l.available_attributes : {} }));
    });
  }

  plans(): Promise<any> {
    return this.cached('plans', 3_600_000, () => this.request('GET', '/v3/plans'));
  }

  /** GET /v3/features/query, every page (unit=imperial always), cached 10 minutes. */
  async features(q: { plan_ids?: number[]; layer_ids?: number[]; included_vetro_ids?: string[]; filter?: string; include_point_assignments?: boolean; include_line_nesting?: boolean }): Promise<V3Feature[]> {
    const base: Record<string, QueryValue> = {
      plan_ids: q.plan_ids, layer_ids: q.layer_ids, included_vetro_ids: q.included_vetro_ids, filter: q.filter,
      include_point_assignments: q.include_point_assignments ? true : undefined, include_line_nesting: q.include_line_nesting ? true : undefined,
      unit: 'imperial',
    };
    const key = `features?${VetroV3Client.query(base)}`;
    return this.cached(key, 600_000, async () => {
      const out: V3Feature[] = [];
      const limit = this.cfg.pageLimit;
      for (let page = 0; page < this.cfg.maxPages; page++) {
        const b: any = await this.request('GET', '/v3/features/query', { ...base, offset: page * limit, limit });
        const arr: any[] = Array.isArray(b) ? b : Array.isArray(b?.features) ? b.features : [];
        out.push(...arr.map(toFeature));
        if (arr.length < limit) return out;
      }
      throw new Error(`VETRO features/query: more than ${this.cfg.maxPages} pages of ${limit}; raise VETRO_MAX_PAGES or narrow the request`);
    });
  }

  /** Features by vetro_id, in batches (ids go in the query string). */
  async byIds(ids: string[], extra: { include_point_assignments?: boolean; include_line_nesting?: boolean } = {}): Promise<V3Feature[]> {
    const uniq = [...new Set(ids.filter(Boolean))];
    for (const id of uniq) if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error(`not a VETRO vetro_id: "${id.slice(0, 40)}"`);
    const out: V3Feature[] = [];
    for (let i = 0; i < uniq.length; i += 100) out.push(...(await this.features({ included_vetro_ids: uniq.slice(i, i + 100), ...extra })));
    return out;
  }

  circuitDetails(vetroIds: string[]): Promise<unknown> {
    return this.request('POST', '/v3/network/circuit_details', undefined, { vetro_ids: vetroIds });
  }

  /** Stored fiberpaths by id, 1 to 1000 ids per request (API reference); larger lists are batched. */
  async circuitData(fiberpathIds: number[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (let i = 0; i < fiberpathIds.length; i += 1000) {
      const b = await this.request('POST', '/v3/network/circuit_data', undefined, { fiberpath_ids: fiberpathIds.slice(i, i + 1000) });
      if (Array.isArray(b)) out.push(...b);
    }
    return out;
  }

  /**
   * A material template by id (`x-vetro.material_template_id` on a feature), cached an hour. VETRO answers 404
   * for a hidden Planning Tool template: that is `null` here, not an error.
   */
  material(id: number): Promise<V3Material | null> {
    return this.cached(`material:${id}`, 3_600_000, async () => {
      try {
        const b: any = await this.request('GET', `/v3/features/templates/material/${id}`);
        const t = Array.isArray(b) ? b.find((x: any) => Number(x?.id) === id) : null;
        if (!t) return null;
        return { id, label: str(t.label) ?? '', manufacturer: str(t.manufacturer), partNumber: str(t.part_number), description: str(t.description) };
      } catch (e) {
        if (/HTTP 404/.test((e as Error).message)) return null;
        throw e;
      }
    });
  }

  terminals(vetroIds: string[]): Promise<unknown> {
    return this.request('POST', '/v3/network/terminals', undefined, { vetro_ids: vetroIds });
  }
}

// ───────────────────────────── data ─────────────────────────────

export interface V3Layer { id: number; label: string; featureType: string; geomType: string | null; attributes: Record<string, any> }
export interface V3Feature {
  geometry: any;
  properties: Record<string, any>;
  vetroId: string;
  layerId: number;
  planId: number | null;
  featureType: string;
  parent: string | null;
  start: string | null;
  end: string | null;
  parentLines: string[];
  materialTemplateId: number | null;
}
/** A fiberpath end: `CircuitEndpointDataEquipment` (port, side a / b) or `CircuitEndpointDataCable` (fiber, side start / end). */
export interface V3CircuitEnd { type: string; vetroId?: string; id?: string; port?: number; side?: string; fiber?: number; pointVetroId?: string; point?: string }
export interface V3Fiberpath { id: number; label?: string; type?: string; start: V3CircuitEnd | null; end: V3CircuitEnd | null }
export interface V3Material { id: number; label: string; manufacturer?: string; partNumber?: string; description?: string }

function toFeature(f: any): V3Feature {
  const x = f?.['x-vetro'] ?? {};
  return {
    geometry: f?.geometry ?? null,
    properties: f?.properties && typeof f.properties === 'object' ? f.properties : {},
    vetroId: String(x.vetro_id ?? ''),
    layerId: Number(x.layer_id),
    planId: x.plan_id === undefined || x.plan_id === null ? null : Number(x.plan_id),
    featureType: String(x.feature_type ?? ''),
    parent: x.parent_vetro_id ? String(x.parent_vetro_id) : null,
    start: x.start_point_vetro_id ? String(x.start_point_vetro_id) : null,
    end: x.end_point_vetro_id ? String(x.end_point_vetro_id) : null,
    parentLines: Array.isArray(x.parent_line_vetro_ids) ? x.parent_line_vetro_ids.map(String) : [],
    materialTemplateId: Number.isInteger(x.material_template_id) ? x.material_template_id : null,
  };
}

export type Role = 'cable' | 'duct' | 'pole' | 'slack' | 'point' | 'junction' | 'co' | 'closure' | 'bridge' | 'service';
const ROLE_OF: Record<string, Role> = {
  fiber_cable: 'cable', duct: 'duct', pole: 'pole', slack_loop: 'slack', network_point: 'point', junction: 'junction',
  chief_office: 'co', equipment_splice_closure: 'closure', bridge_cable: 'bridge', service_location: 'service',
};

export const ROLES: Role[] = ['cable', 'duct', 'pole', 'slack', 'point', 'junction', 'co', 'closure', 'bridge', 'service'];
export const FEATURE_TYPE_OF: Record<Role, string> = Object.fromEntries(Object.entries(ROLE_OF).map(([ft, r]) => [r, ft])) as Record<Role, string>;

/** Layers by role: from `feature_type`, or for a role named in VETRO_LAYERS, exactly the layer ids given there. */
export function classifyLayers(layers: V3Layer[], override: Partial<Record<Role, number[]>> = {}): Record<Role, V3Layer[]> {
  const out = Object.fromEntries(ROLES.map((r) => [r, [] as V3Layer[]])) as Record<Role, V3Layer[]>;
  for (const l of layers) {
    const r = ROLE_OF[l.featureType];
    if (r && !override[r]) out[r].push(l);
  }
  for (const [r, ids] of Object.entries(override) as Array<[Role, number[]]>) out[r] = layers.filter((l) => ids.includes(l.id));
  return out;
}

/** What the locator loses when VETRO has no layer for a role (none for the roles it can do without). */
const ROLE_LOSS: Partial<Record<Role, string>> = {
  slack: 'no slack loops are read from VETRO',
  closure: 'no splice closures are read from VETRO',
  duct: 'underground spans come only from the placement attribute',
  pole: 'no poles are read from VETRO',
  point: 'no handholes, cabinets or other network points are read from VETRO',
};

// ───────────────────────────── attribute auto-detect ─────────────────────────────

export interface AttrPick { key: keyof AttrMap; name: string | null; how: string; candidates: string[] }

/**
 * An attribute's kind from its `available_attributes` metadata. The API reference documents `html_element`,
 * `html_input_type`, `minimum`, `maximum` and `permitted_values` (no data type field), so: an HTML number or
 * range input, or a minimum / maximum, is numeric; a textarea, a select, a list of permitted values, or a
 * text-like input is text; anything else is unknown and the name rule alone decides.
 */
export function attrType(meta: any): 'number' | 'string' | 'unknown' {
  if (!meta || typeof meta !== 'object') return 'unknown';
  const input = typeof meta.html_input_type === 'string' ? meta.html_input_type.toLowerCase() : '';
  const el = typeof meta.html_element === 'string' ? meta.html_element.toLowerCase() : '';
  if (input === 'number' || input === 'range') return 'number';
  if (typeof meta.minimum === 'number' || typeof meta.maximum === 'number') return 'number';
  if (el === 'textarea' || el === 'select' || (Array.isArray(meta.permitted_values) && meta.permitted_values.length)) return 'string';
  if (['text', 'radio', 'checkbox', 'date', 'datetime-local', 'email', 'url', 'tel', 'search'].includes(input)) return 'string';
  return 'unknown';
}

const RULES: Array<{ key: keyof AttrMap; roles: Role[]; re: RegExp; numeric: boolean; words: string }> = [
  { key: 'slackLength', roles: ['slack'], re: /slack|length|coil|loop/i, numeric: true, words: 'numeric slack-loop attribute named like slack / length / coil / loop' },
  { key: 'markIn', roles: ['pole', 'point', 'junction', 'co'], re: /(foot|feet|footage|mark|seq).*(in\b|start|begin)/i, numeric: true, words: 'numeric structure attribute named like footage / mark / seq with in / start' },
  { key: 'markOut', roles: ['pole', 'point', 'junction', 'co'], re: /(foot|feet|footage|mark|seq).*(out\b|end|finish)/i, numeric: true, words: 'numeric structure attribute named like footage / mark / seq with out / end' },
  { key: 'fiberCount', roles: ['cable'], re: /fib(er|re)s?.?count|^count$|strand.?count|^fibers?$|^strands?$/i, numeric: true, words: 'numeric cable attribute named like fiber count / strands' },
  { key: 'cableType', roles: ['cable'], re: /cable.?type|^type$|cable.?spec|^spec|model|construction/i, numeric: false, words: 'cable attribute named like cable type / spec / model' },
  { key: 'placement', roles: ['cable'], re: /placement|install(ation)?.?(type|method)|aerial.?ug|place.?type/i, numeric: false, words: 'cable attribute named like placement / installation type' },
  { key: 'pointType', roles: ['point'], re: /^(point.?)?type$|kind|category|structure.?type|class/i, numeric: false, words: 'network-point attribute named like type / kind / category' },
  { key: 'closureCoil', roles: ['closure'], re: /coil|slack|storage/i, numeric: true, words: 'numeric closure attribute named like coil / slack / storage' },
  { key: 'label', roles: ['cable', 'pole', 'point', 'co', 'junction'], re: /^(name|label)$/i, numeric: false, words: 'attribute named exactly name or label' },
];

/** Pick each attribute the locator needs: VETRO_ATTRS first, else exactly one name matching the stated rule, else none. */
export function detectAttrs(roles: Record<Role, V3Layer[]>, configured: AttrMap): AttrPick[] {
  return RULES.map((rule) => {
    const layers = rule.roles.flatMap((r) => roles[r]);
    const names = new Set<string>();
    for (const l of layers) {
      for (const [n, meta] of Object.entries(l.attributes)) {
        if (!rule.re.test(n) || n === 'ID') continue;
        const t = attrType(meta);
        if (rule.numeric && t === 'string') continue;
        if (!rule.numeric && t === 'number') continue;
        names.add(n);
      }
    }
    const cands = [...names].sort();
    const want = configured[rule.key];
    if (want) {
      const exists = layers.some((l) => Object.prototype.hasOwnProperty.call(l.attributes, want));
      return { key: rule.key, name: want, how: `VETRO_ATTRS${exists ? '' : ' (not in available_attributes of the matching layers: check the spelling)'}`, candidates: cands };
    }
    if (cands.length === 1) return { key: rule.key, name: cands[0], how: `auto: the only ${rule.words}`, candidates: cands };
    if (cands.length > 1) return { key: rule.key, name: null, how: `ambiguous: ${cands.length} attributes match (${rule.words}); set VETRO_ATTRS.${rule.key}`, candidates: cands };
    return { key: rule.key, name: null, how: `not found: no ${rule.words}`, candidates: [] };
  });
}

// ───────────────────────────── route building ─────────────────────────────

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
const str = (v: unknown): string | undefined => (v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim());

/**
 * Organization-entered text (IDs, names, labels) as it may appear in a route: control, format (bidi,
 * zero-width), private-use and unassigned code points removed, whitespace collapsed, length capped. IDs
 * are compared exactly downstream (report_location), so they are cleaned once, here, at the source.
 */
export function plain(v: unknown, max: number): string | undefined {
  const t = str(v);
  if (t === undefined) return undefined;
  const c = t.normalize('NFKC').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, '').trim().slice(0, max).trim();
  return c || undefined;
}
const pid = (v: unknown) => plain(v, 64);
const plabel = (v: unknown) => plain(v, 120);

function kindOfPoint(v: string | undefined): StructureKind | null {
  if (!v) return null;
  if (/hand.?hole|\bhh\b/i.test(v)) return 'handhole';
  if (/man.?hole|\bmh\b/i.test(v)) return 'manhole';
  if (/vault/i.test(v)) return 'vault';
  if (/cabinet|\bfdh\b|\bfdc\b|hub|\bcab\b/i.test(v)) return 'cabinet';
  if (/ped/i.test(v)) return 'pedestal';
  if (/building|bldg|mdu/i.test(v)) return 'building';
  if (/pole/i.test(v)) return 'pole';
  return null;
}

interface Assumption { what: string; value: string; source: string }

/** A structure while it is built: the VETRO bookkeeping is stripped before the route is validated. */
type VStruct = RouteStructure & { vetroId: string; slackLoops: Record<string, number>; slackOverride?: number };

interface Section {
  cableVetroId: string;
  cableId: string;
  label?: string;
  planId: number | null;
  startPoint: string | null;               // vetro ids, in the direction of travel
  endPoint: string | null;
  spec: CableSpec;
  structures: VStruct[];
  insidePlant: { ifcFt: number; entranceCoilFt: number; bIfcFt: number; bEntranceCoilFt: number };
  markTolPct?: number;
  lengthFt: number;
}

interface BuildCtx {
  attrs: Record<keyof AttrMap, string | null>;
  picks: AttrPick[];
  warnings: string[];
  assumptions: Assumption[];
}

export interface V3ProviderOptions extends ClientOptions {
  env?: NodeJS.ProcessEnv;
}

export class VetroV3Provider implements PlantProvider {
  readonly name = 'vetro';
  readonly ready: boolean;
  readonly status: string;
  readonly client: VetroV3Client | null = null;
  readonly cfg: V3Config | null = null;

  constructor(opts: V3ProviderOptions = {}) {
    const env = opts.env ?? process.env;
    const { config, problems, missing } = v3ConfigFromEnv(env);
    this.cfg = config;
    if (config) this.client = new VetroV3Client(config, opts);
    this.ready = !!config;
    if (config) {
      const r = RATE[config.tokenClass];
      this.status = `VETRO v3 (Integrations API) at ${config.baseUrl.origin}: token set (${config.tokenClass} class, budget ${r.max} requests per ${r.windowMs / 1000} s), read-only endpoints only. Run "bsx vetro status" to check the token.`;
    } else {
      const parts: string[] = [];
      if (missing.length) parts.push(`not configured: set ${missing.join(', ')}`);
      if (problems.length) parts.push(problems.join('; '));
      this.status = `VETRO v3 unavailable: ${parts.join('; ')}. See docs/vetro-adapter.md.`;
    }
  }

  private c(): VetroV3Client {
    if (!this.client) throw new Error(this.status);
    return this.client;
  }

  /** Called by the webhook receiver: the next route build reads the features from VETRO again. */
  invalidate(): void {
    this.client?.invalidateFeatures();
  }

  async roles(): Promise<Record<Role, V3Layer[]>> {
    return classifyLayers(await this.c().layers(), this.cfg?.layers ?? {});
  }

  /** One line per role the locator uses that has no layer in this tenant (empty when all are found). */
  async missingRoles(): Promise<string[]> {
    const roles = await this.roles();
    const out: string[] = [];
    for (const [r, loss] of Object.entries(ROLE_LOSS) as Array<[Role, string]>) {
      if (roles[r].length) continue;
      out.push(`No VETRO layer ${this.cfg?.layers[r] ? `among VETRO_LAYERS.${r} ids` : `with feature_type ${FEATURE_TYPE_OF[r]}`}: ${loss}. If your tenant keeps them on another layer, set VETRO_LAYERS, e.g. {"${r}":[<layer id>]} (bsx vetro layers lists the ids).`);
    }
    return out;
  }

  async attributePicks(): Promise<AttrPick[]> {
    return detectAttrs(await this.roles(), this.cfg?.attrs ?? {});
  }

  private async ctx(): Promise<BuildCtx> {
    const picks = await this.attributePicks();
    const attrs = Object.fromEntries(ATTR_KEYS.map((k) => [k, picks.find((p) => p.key === k)?.name ?? null])) as Record<keyof AttrMap, string | null>;
    const warnings: string[] = [...(await this.missingRoles())];
    for (const p of picks) if (!p.name && p.key !== 'label' && p.key !== 'closureCoil' && p.key !== 'pointType' && p.key !== 'placement') warnings.push(`VETRO attribute ${p.key}: ${p.how}${p.candidates.length ? ` (${p.candidates.join(', ')})` : ''}.`);
    for (const p of picks) if (p.name && p.how.startsWith('auto')) warnings.push(`VETRO attribute ${p.key} = "${p.name}" (${p.how}); set VETRO_ATTRS.${p.key} to confirm.`);
    return { attrs, picks, warnings, assumptions: [] };
  }

  /** A value VETRO does not store: per-cable override, else VETRO_DEFAULTS, else built-in (each non-override use is warned). */
  private pick<K extends keyof V3Defaults>(ctx: BuildCtx, key: K, cableKeys: string[], what: string, advice: string): V3Defaults[K] | undefined {
    const ov = cableKeys.map((k) => this.cfg?.overrides[k]).find((o) => o && o[key] !== undefined);
    if (ov) {
      ctx.assumptions.push({ what, value: String(JSON.stringify(ov[key])), source: 'VETRO_ROUTE_OVERRIDES' });
      return ov[key];
    }
    const d = this.cfg?.defaults[key];
    if (d !== undefined) {
      ctx.assumptions.push({ what, value: String(JSON.stringify(d)), source: 'VETRO_DEFAULTS' });
      ctx.warnings.push(`${cap(what)} not in VETRO: using ${fmtVal(d, key)} from VETRO_DEFAULTS${advice ? `, ${advice}` : ''}.`);
      return d;
    }
    const b = (BUILT_IN as Record<string, unknown>)[key] as V3Defaults[K] | undefined;
    if (b !== undefined) {
      ctx.assumptions.push({ what, value: String(JSON.stringify(b)), source: 'built-in default' });
      ctx.warnings.push(`${cap(what)} not in VETRO and not in VETRO_DEFAULTS: using the built-in ${fmtVal(b, key)}${advice ? `, ${advice}` : ''}.`);
    }
    return b;
  }

  /** One cable, in the direction of travel, as structures with spans (no route-level fields). */
  private async section(cableVetroId: string, rev: boolean, ctx: BuildCtx): Promise<Section> {
    const c = this.c();
    const roles = await this.roles();
    const cfg = this.cfg as V3Config;
    const [cable] = (await c.byIds([cableVetroId], { include_point_assignments: true, include_line_nesting: true })).filter((f) => f.vetroId === cableVetroId);
    if (!cable) throw new Error(`VETRO has no feature ${cableVetroId}`);
    if (cable.featureType !== 'fiber_cable' && !roles.cable.some((l) => l.id === cable.layerId)) throw new Error(`VETRO feature ${cableVetroId} is a ${cable.featureType || 'feature'}, not a fiber cable`);
    let coords = lineCoords(cable.geometry);
    if (!coords) throw new Error(`VETRO cable ${cableVetroId} has no LineString geometry`);
    const cableId = pid(cable.properties.ID) ?? cableVetroId;
    const keys = [cableId, cableVetroId];
    // the cable's two end points
    const ends = await c.byIds([cable.start, cable.end].filter((x): x is string => !!x));
    const startF = ends.find((f) => f.vetroId === cable.start) ?? null;
    const endF = ends.find((f) => f.vetroId === cable.end) ?? null;
    if (!cable.start || !cable.end) ctx.warnings.push(`Cable ${cableId} has no start/end point assignment in VETRO; the line's own direction was used for A to B.`);
    // orient the line from its start point
    let line = polyline(coords);
    const sPt = startF ? pointCoords(startF.geometry) : null;
    if (sPt && project(line, sPt).chainageFt > line.lengthFt / 2) {
      coords = [...coords].reverse();
      line = polyline(coords);
    }
    let startPoint = cable.start;
    let endPoint = cable.end;
    if (rev) {
      coords = [...coords].reverse();
      line = polyline(coords);
      [startPoint, endPoint] = [endPoint, startPoint];
    }
    // candidate structures from the cable's plan (and any extra plans)
    const planIds = [...new Set([cable.planId, ...cfg.extraPlanIds].filter((x): x is number => typeof x === 'number'))];
    const structLayers = [...roles.pole, ...roles.point, ...roles.junction, ...roles.co].map((l) => l.id);
    const cands = planIds.length && structLayers.length ? await c.features({ plan_ids: planIds, layer_ids: structLayers }) : [];
    for (const e of [startF, endF]) if (e && !cands.some((f) => f.vetroId === e.vetroId)) cands.push(e);
    const snap = cfg.snapFt;
    const onLine: Array<{ f: V3Feature; ch: number; pt: [number, number] }> = [];
    let dropped = 0;
    for (const f of cands) {
      const pt = pointCoords(f.geometry);
      if (!pt) continue;
      const p = project(line, pt);
      const isEnd = f.vetroId === startPoint || f.vetroId === endPoint;
      if (p.offsetFt > snap && !(isEnd && p.offsetFt <= Math.max(4 * snap, 100))) {
        dropped++;
        continue;
      }
      onLine.push({ f, ch: f.vetroId === startPoint ? 0 : f.vetroId === endPoint ? line.lengthFt : p.chainageFt, pt });
    }
    onLine.sort((a, b) => a.ch - b.ch);
    if (onLine.length < 2) throw new Error(`Cable ${cableId}: fewer than two structures within ${snap} ft of the line (${dropped} further away); check VETRO_SNAP_FT and the plan`);
    // ducts: the chainage extent each covers along this cable
    const ductExt: Array<[number, number]> = [];
    if (cable.parentLines.length) {
      for (const d of await c.byIds(cable.parentLines)) {
        const dc = lineCoords(d.geometry);
        if (!dc) continue;
        const pr = dc.map((pt) => project(line, pt)).filter((p) => p.offsetFt <= Math.max(snap, 25));
        if (pr.length) ductExt.push([Math.min(...pr.map((p) => p.chainageFt)), Math.max(...pr.map((p) => p.chainageFt))]);
      }
    }
    const placement = ctx.attrs.placement ? str(cable.properties[ctx.attrs.placement]) : undefined;
    const placeUg = placement ? /under|\bug\b|buri|duct|conduit|bore/i.test(placement) : false;
    const placeAer = placement ? /aer|over|lash|strand|adss/i.test(placement) : false;
    if (!ductExt.length && !placement) ctx.warnings.push(`Cable ${cableId}: no duct nesting and no placement attribute in VETRO; every span assumed aerial.`);
    const ovS = keys.map((k) => this.cfg?.overrides[k]?.structures).find(Boolean) ?? {};
    // structures
    const used = new Map<string, number>();
    const S: VStruct[] = onLine.map((o, i) => {
      const f = o.f;
      let id = pid(f.properties.ID) ?? f.vetroId;
      const n = (used.get(id) ?? 0) + 1;
      used.set(id, n);
      if (n > 1) {
        ctx.warnings.push(`Two structures on ${cableId} have ID ${id}; the second is ${id}#${n}.`);
        id = `${id}#${n}`;
      }
      const role = roles.co.some((l) => l.id === f.layerId) || f.featureType === 'chief_office' ? 'co' : roles.pole.some((l) => l.id === f.layerId) || f.featureType === 'pole' ? 'pole' : roles.junction.some((l) => l.id === f.layerId) ? 'junction' : 'point';
      let kind: StructureKind = role === 'co' ? 'hut' : role === 'pole' ? 'pole' : 'other';
      if (role === 'point') kind = kindOfPoint(ctx.attrs.pointType ? str(f.properties[ctx.attrs.pointType]) : undefined) ?? kindOfPoint(str(f.properties.ID)) ?? 'other';
      const st: VStruct = { id, kind, spanFt: i === 0 ? 0 : round(o.ch - onLine[i - 1].ch, 1), lat: o.pt[1], lon: o.pt[0], source: { provider: 'vetro', id: f.vetroId }, vetroId: f.vetroId, slackLoops: {} };
      const label = ctx.attrs.label ? plabel(f.properties[ctx.attrs.label]) : undefined;
      if (label && label !== id) st.label = label;
      if (ctx.attrs.markIn) {
        const mk = num(f.properties[ctx.attrs.markIn]);
        if (mk !== undefined) st.mark = mk;
      }
      if (ctx.attrs.markOut) {
        const mk = num(f.properties[ctx.attrs.markOut]);
        if (mk !== undefined) st.markOut = mk;
      }
      return st;
    });
    const unknownKinds = S.filter((s) => s.kind === 'other').length;
    if (unknownKinds) ctx.warnings.push(`${unknownKinds} network point${unknownKinds > 1 ? 's' : ''} on ${cableId} with no recognizable type${ctx.attrs.pointType ? ` in "${ctx.attrs.pointType}"` : ' (no pointType attribute)'}: kind "other".`);
    if (rev) {
      // marks were recorded in the cable's own direction: in and out swap
      for (const s of S) [s.mark, s.markOut] = [s.markOut, s.mark];
      for (const s of S) {
        if (s.mark === undefined) delete s.mark;
        if (s.markOut === undefined) delete s.markOut;
      }
    }
    // spans: UG where a duct this cable is nested in covers it, else the placement attribute, else aerial
    for (let i = 1; i < S.length; i++) {
      const a = onLine[i - 1].ch;
      const b = onLine[i].ch;
      const inDuct = ductExt.some(([x, y]) => a >= x - 10 && b <= y + 10);
      S[i].spanType = inDuct ? 'ug' : placeUg && !placeAer ? 'ug' : 'aerial';
      const o = ovS[S[i].id];
      if (o?.spanType) S[i].spanType = o.spanType;
    }
    // slack loops. A loop whose parent_vetro_id is a structure on this cable goes there; a loop whose parent is
    // this cable, or that has no parent, goes to the nearest structure within the snap distance; a loop whose
    // parent is some other feature (for example another cable at a shared pole) is not this cable's and is left off.
    if (roles.slack.length && planIds.length) {
      const loops = await c.features({ plan_ids: planIds, layer_ids: roles.slack.map((l) => l.id) });
      const onIds = new Map(S.map((x) => [x.vetroId, x]));
      let noLen = 0;
      let far = 0;
      let other = 0;
      for (const f of loops) {
        const pt = pointCoords(f.geometry);
        let target: VStruct | undefined;
        if (f.parent && onIds.has(f.parent)) target = onIds.get(f.parent);
        else if (f.parent && f.parent !== cable.vetroId) {
          if (pt && project(line, pt).offsetFt <= snap) other++;
          continue;
        } else if (pt) {
          let best: { s: VStruct; d: number } | null = null;
          for (const x of S) {
            const d = haversineFt(pt, [x.lon as number, x.lat as number]);
            if (!best || d < best.d) best = { s: x, d };
          }
          if (!best || best.d > snap) {
            if (project(line, pt).offsetFt <= snap) far++;
            continue;
          }
          target = best.s;
        }
        if (!target) continue;
        let len = ctx.attrs.slackLength ? num(f.properties[ctx.attrs.slackLength]) : undefined;
        if (len === undefined) {
          noLen++;
          len = this.pick(ctx, 'slackFt', keys, 'slack loop length', 'set VETRO_ATTRS.slackLength') ?? 0;
        }
        if (len > 0) target.slackLoops[f.vetroId] = len;
      }
      for (const x of S) {
        const t = Object.values(x.slackLoops).reduce((a, b) => a + b, 0);
        if (t > 0) x.slackFt = round(t, 1);
      }
      if (noLen) ctx.warnings.push(`${noLen} slack loop${noLen > 1 ? 's' : ''} on ${cableId} without a length${ctx.attrs.slackLength ? ` in "${ctx.attrs.slackLength}"` : ''}.`);
      if (far) ctx.warnings.push(`${far} slack loop${far > 1 ? 's' : ''} next to ${cableId} but more than ${snap} ft from any structure; not attached.`);
      if (other) ctx.warnings.push(`${other} slack loop${other > 1 ? 's' : ''} within ${snap} ft of ${cableId} ${other > 1 ? 'have' : 'has'} a parent_vetro_id that is another feature (not this cable or a structure on it); left off. If one is on this cable, set slackFt for that structure in VETRO_ROUTE_OVERRIDES.`);
    }
    // splice closures: equipment with no geometry, placed by its parent point
    if (roles.closure.length && planIds.length) {
      const closures = await c.features({ plan_ids: planIds, layer_ids: roles.closure.map((l) => l.id) });
      let coilDefault: number | undefined;
      const closuresOn: string[] = [];
      for (const f of closures) {
        const s = f.parent ? S.find((x) => x.vetroId === f.parent) : undefined;
        if (!s) continue;
        const cid = pid(f.properties.ID) ?? f.vetroId;
        if (s.splice) {
          ctx.warnings.push(`${s.id} has two splice closures (${s.splice.id}, ${cid}); kept the first.`);
          continue;
        }
        let total = ctx.attrs.closureCoil ? num(f.properties[ctx.attrs.closureCoil]) : undefined;
        const so = ovS[s.id]?.spliceCoilFtTotal;
        if (so !== undefined) total = so;
        if (total === undefined) {
          coilDefault ??= this.pick(ctx, 'spliceCoilFtTotal', keys, 'splice closure coil (total at the closure)', 'measure one and set VETRO_DEFAULTS.spliceCoilFtTotal') ?? 0;
          total = coilDefault;
        }
        s.splice = { id: cid, coilFtTotal: total, note: 'splice closure from VETRO (at this structure; spliced or expressed is not read from VETRO)' };
        closuresOn.push(`${cid} at ${s.id}`);
        // a jump in the recorded jacket marks across the closure means a new reel
        if (typeof s.mark === 'number' && typeof s.markOut === 'number') {
          const stored = (s.slackFt ?? 0) + total;
          const gap = Math.abs(Math.abs(s.markOut - s.mark) - stored);
          if (gap > Math.max(20, 0.05 * stored)) {
            s.splice.reelAfter = `${cid} reel`;
            ctx.warnings.push(`Reel change inferred at ${cid} on ${s.id}: jacket mark ${s.mark} in, ${s.markOut} out, ${fmt(stored)} ft stored.`);
          }
        }
      }
      if (closuresOn.length) ctx.warnings.push(`Splice closure${closuresOn.length > 1 ? 's' : ''} on ${cableId}: ${closuresOn.join(', ')}. VETRO places ${closuresOn.length > 1 ? 'them' : 'it'} at ${closuresOn.length > 1 ? 'these structures' : 'this structure'}; these read endpoints do not say whether this fiber is spliced there or passes through, so each counts as a splice point with its stored coil.`);
    }
    // structure overrides (as-built facts VETRO does not hold)
    for (const s of S) {
      const o = ovS[s.id];
      if (!o) continue;
      if (o.patch !== undefined) {
        if (o.patch) s.patch = true;
        else delete s.patch;
      }
      if (o.reelAfter !== undefined || o.fiberTypeAfter !== undefined || o.groupIndexAfter !== undefined) {
        if (!s.splice) ctx.warnings.push(`VETRO_ROUTE_OVERRIDES sets splice details at ${s.id}, but VETRO has no splice closure there; ignored.`);
        else {
          if (o.reelAfter !== undefined) s.splice.reelAfter = o.reelAfter;
          if (rev && (o.fiberTypeAfter !== undefined || o.groupIndexAfter !== undefined)) {
            ctx.warnings.push(`VETRO_ROUTE_OVERRIDES fiberTypeAfter at ${s.id} is in the A to B sense; not applied to this route built from the B end.`);
          } else {
            if (o.fiberTypeAfter !== undefined) s.splice.fiberTypeAfter = o.fiberTypeAfter;
            if (o.groupIndexAfter !== undefined) s.splice.groupIndexAfter = Object.fromEntries(Object.entries(o.groupIndexAfter).map(([k, v]) => [Number(k), v]));
          }
        }
      }
      if (o.slackFt !== undefined) {
        s.slackOverride = o.slackFt;
        if (o.slackFt > 0) s.slackFt = o.slackFt;
        else delete s.slackFt;
      }
      if (o.kind) s.kind = o.kind;
      if (o.mark !== undefined) s.mark = o.mark;
      if (o.markOut !== undefined) s.markOut = o.markOut;
    }
    // risers: at each pole where the placement changes
    let riserDefault: number | undefined;
    for (let i = 1; i < S.length - 1; i++) {
      const s = S[i];
      const o = ovS[s.id];
      if (o?.riserFt !== undefined) {
        if (o.riserFt > 0) s.riserFt = o.riserFt;
        continue;
      }
      if (s.kind !== 'pole' || S[i].spanType === S[i + 1].spanType) continue;
      riserDefault ??= this.pick(ctx, 'riserFt', keys, 'riser at poles where the cable goes between aerial and UG', 'set VETRO_DEFAULTS.riserFt or per pole in VETRO_ROUTE_OVERRIDES') ?? 0;
      if (riserDefault > 0) s.riserFt = riserDefault;
    }
    if (dropped) ctx.assumptions.push({ what: `structures in the plan more than ${snap} ft from ${cableId}`, value: String(dropped), source: 'not on this cable (VETRO_SNAP_FT)' });
    // the cable spec
    const helix = this.pick(ctx, 'helixFactorPct', keys, `helix factor of ${cableId}`, 'calibrate against a known splice') as number;
    const type0 = ctx.attrs.cableType ? plabel(cable.properties[ctx.attrs.cableType]) : undefined;
    // the cable's material template (x-vetro.material_template_id): manufacturer, part number and label
    let mat: V3Material | null = null;
    if (cable.materialTemplateId !== null) {
      try {
        mat = await c.material(cable.materialTemplateId);
      } catch (e) {
        ctx.warnings.push(`Material template ${cable.materialTemplateId} of ${cableId} could not be read (${(e as Error).message.slice(0, 120)}); the cable spec comes from attributes and defaults.`);
      }
    }
    const matText = mat ? plain([mat.manufacturer, mat.partNumber, mat.label, mat.description].filter(Boolean).join(' '), 200) : undefined;
    const ituRe = /G\.?\s?65[257](\.?[A-D]\d?)?/i;
    const fromAttr = type0 ? ituRe.exec(type0) : null;
    const fromMat = !fromAttr && matText ? ituRe.exec(matText) : null;
    const itu = fromAttr ?? fromMat;
    const ovType = keys.map((k) => this.cfg?.overrides[k]?.fiberType).find(Boolean);
    let fiberType: string;
    if (!ovType && itu) {
      fiberType = itu[0].toUpperCase().replace(/[^A-Z0-9]/g, '');
      ctx.assumptions.push({ what: `fiber type of ${cableId}`, value: fiberType, source: fromAttr ? `VETRO attribute "${ctx.attrs.cableType}" ("${type0}")` : `VETRO material template ${mat!.id} ("${matText}")` });
    } else fiberType = (this.pick(ctx, 'fiberType', keys, `fiber type of ${cableId}`, 'the group index follows it') as string) ?? 'G652D';
    const spec: CableSpec = { name: cableId, fiberType, helixFactorPct: helix };
    const count = ctx.attrs.fiberCount ? num(cable.properties[ctx.attrs.fiberCount]) : undefined;
    if (count !== undefined && Number.isInteger(count) && count > 0) spec.count = count;
    const sag = this.pick(ctx, 'sagPct', keys, `sag allowance of ${cableId}`, '');
    if (sag !== undefined) spec.sagPct = sag;
    const tolH = this.pick(ctx, 'helixTolPct', keys, `helix tolerance of ${cableId}`, '');
    if (tolH !== undefined) spec.helixTolPct = tolH;
    const gi = this.pick(ctx, 'groupIndex', keys, `group index of ${cableId}`, 'from the cable data sheet');
    if (gi) spec.groupIndex = gi;
    const specText = [type0, matText].filter(Boolean).join('; ');
    if (specText) spec.spec = specText;
    const markTolPct = this.cfg?.overrides[cableId]?.markTolPct ?? this.cfg?.overrides[cableVetroId]?.markTolPct ?? this.cfg?.defaults.markTolPct;
    return {
      cableVetroId, cableId, label: ctx.attrs.label ? plabel(cable.properties[ctx.attrs.label]) : undefined, planId: cable.planId, startPoint, endPoint, spec, structures: S,
      insidePlant: { ifcFt: 0, entranceCoilFt: 0, bIfcFt: 0, bEntranceCoilFt: 0 }, markTolPct, lengthFt: line.lengthFt,
    };
  }

  /** A route from one cable (optionally reversed) or a path of cables. */
  async getRoute(id: string): Promise<PlantRoute> {
    const rid = String(id).trim();
    const m = /^vetro:(path:)?([A-Za-z0-9_,:-]{1,4000})$/.exec(rid);
    if (!m) throw new Error(`VETRO v3: route ids are vetro:<cable vetro_id>, vetro:<vetro_id>:rev or vetro:path:<id1>,<id2>; got "${rid.slice(0, 60)}"`);
    const ctx = await this.ctx();
    if (m[1]) {
      const ids = m[2].split(',').map((x) => x.trim()).filter(Boolean);
      if (ids.length < 2) throw new Error('vetro:path needs two or more cable vetro_ids');
      return this.pathRoute(ids, ctx, rid);
    }
    const [vid, flag] = m[2].split(':');
    if (flag !== undefined && flag !== 'rev') throw new Error(`VETRO v3: unknown route suffix ":${flag}" (only :rev)`);
    const sec = await this.section(vid, flag === 'rev', ctx);
    return this.assemble(rid, [sec], ctx);
  }

  private async pathRoute(ids: string[], ctx: BuildCtx, rid: string): Promise<PlantRoute> {
    // orient each cable so consecutive cables meet at a shared point
    const secs: Section[] = [];
    const first = await this.section(ids[0], false, ctx);
    const second = await this.section(ids[1], false, ctx);
    const meet = (a: Section, b: Section) => [a.endPoint, a.startPoint].find((p) => p && (p === b.startPoint || p === b.endPoint));
    const shared01 = meet(first, second);
    if (!shared01) throw new Error(`Cables ${first.cableId} and ${second.cableId} do not share an end point in VETRO; list the cables in order along the strand`);
    secs.push(shared01 === first.endPoint ? first : await this.section(ids[0], true, ctx));
    for (let k = 1; k < ids.length; k++) {
      const prev = secs[k - 1];
      const fwd = k === 1 ? second : await this.section(ids[k], false, ctx);
      if (fwd.startPoint && fwd.startPoint === prev.endPoint) secs.push(fwd);
      else if (fwd.endPoint && fwd.endPoint === prev.endPoint) secs.push(await this.section(ids[k], true, ctx));
      else throw new Error(`Cable ${fwd.cableId} does not start or end where ${prev.cableId} ends (${prev.endPoint ?? 'no end point'})`);
    }
    return this.assemble(rid, secs, ctx);
  }

  private assemble(rid: string, secs: Section[], ctx: BuildCtx): PlantRoute {
    const all: VStruct[] = [];
    let joinRiser: number | undefined;
    secs.forEach((sec, k) => {
      if (k === 0) {
        all.push(...sec.structures);
        return;
      }
      // the join: one VETRO structure ends the previous cable and starts this one. Both sections read the
      // same slack loops there, so they are merged by vetro_id, never added twice.
      const join = all[all.length - 1];
      const head = sec.structures[0];
      if (join.slackOverride === undefined && head.slackOverride === undefined) {
        join.slackLoops = { ...join.slackLoops, ...head.slackLoops };
        const t = Object.values(join.slackLoops).reduce((a, b) => a + b, 0);
        if (t > 0) join.slackFt = round(t, 1);
      } else {
        const o = join.slackOverride ?? (head.slackOverride as number);
        if (o > 0) join.slackFt = o;
        else delete join.slackFt;
      }
      if (head.markOut !== undefined) join.markOut = head.markOut;
      // a pole where an aerial cable meets an underground one has a riser, as at any other pole
      const before = all.length > 1 ? join.spanType : undefined;
      const after = sec.structures[1]?.spanType;
      if (join.kind === 'pole' && before && after && before !== after && !join.riserFt) {
        joinRiser ??= this.pick(ctx, 'riserFt', [secs[k - 1].cableId, secs[k - 1].cableVetroId], 'riser at poles where the cable goes between aerial and UG', 'set VETRO_DEFAULTS.riserFt or per pole in VETRO_ROUTE_OVERRIDES') ?? 0;
        if (joinRiser > 0) join.riserFt = joinRiser;
      }
      const splice = head.splice ?? join.splice ?? { id: `JOIN-${join.id}`, coilFtTotal: 0, note: 'assumed splice where the cables meet' };
      if (!head.splice && !join.splice) ctx.warnings.push(`No splice closure recorded at ${join.id} where ${secs[k - 1].cableId} meets ${sec.cableId}; assumed a splice there with no coil.`);
      join.splice = { ...splice, cableAfter: sec.spec, reelAfter: splice.reelAfter ?? `${sec.cableId} reel` };
      all.push(...sec.structures.slice(1));
    });
    // ids unique across the whole path
    const seen = new Map<string, number>();
    for (const s of all) {
      const n = (seen.get(s.id) ?? 0) + 1;
      seen.set(s.id, n);
      if (n > 1) s.id = `${s.id}#${n}`;
    }
    const first = secs[0];
    const last = secs[secs.length - 1];
    const keys0 = [first.cableId, first.cableVetroId];
    const keysL = [last.cableId, last.cableVetroId];
    const ifc = this.pick(ctx, 'ifcFt', keys0, 'IFC length at the A end', 'measure FDP to entrance splice') ?? 0;
    const coil = this.pick(ctx, 'entranceCoilFt', keys0, 'entrance coil at the A end', '') ?? 0;
    const bIfc = this.cfg?.overrides[keysL[0]]?.bIfcFt ?? this.cfg?.overrides[keysL[1]]?.bIfcFt ?? this.cfg?.defaults.bIfcFt;
    const bCoil = this.cfg?.overrides[keysL[0]]?.bEntranceCoilFt ?? this.cfg?.overrides[keysL[1]]?.bEntranceCoilFt ?? this.cfg?.defaults.bEntranceCoilFt;
    const S: RouteStructure[] = all.map((s) => {
      const { vetroId: _v, slackLoops: _l, slackOverride: _o, ...rest } = s;
      void _v;
      void _l;
      void _o;
      return rest;
    });
    S[0].spanFt = 0;
    const aName = S[0].label ?? S[0].id;
    const bName = S[S.length - 1].label ?? S[S.length - 1].id;
    const route = {
      id: rid,
      name: `${secs.map((x) => x.cableId).join(' + ')} ${aName} to ${bName}`,
      provider: 'vetro' as const,
      sourceIds: { vetro: secs.map((x) => x.cableVetroId).join(','), plan: secs.map((x) => String(x.planId ?? '')).join(',') },
      cable: { ...first.spec, ...(first.markTolPct !== undefined ? { markTolPct: first.markTolPct } : {}) },
      insidePlant: { ifcFt: ifc, entranceCoilFt: coil, ...(bIfc !== undefined ? { bIfcFt: bIfc } : {}), ...(bCoil !== undefined ? { bEntranceCoilFt: bCoil } : {}) },
      structures: S,
      aEnd: { id: S[0].id, name: aName },
      bEnd: { id: S[S.length - 1].id, name: bName },
      meta: {
        importedFrom: 'vetro-v3',
        vetro: {
          cables: secs.map((x) => ({ id: x.cableId, vetroId: x.cableVetroId, planId: x.planId, lengthFt: round(x.lengthFt, 1), startPoint: x.startPoint, endPoint: x.endPoint })),
          snapFt: this.cfg?.snapFt, attributes: ctx.picks.map((p) => ({ key: p.key, name: p.name, how: p.how })),
          assumptions: ctx.assumptions.filter((a, i, arr) => arr.findIndex((b) => b.what === a.what && b.value === a.value && b.source === a.source) === i),
        },
        importWarnings: [...new Set(ctx.warnings)],
      },
    };
    return validateRoute(route, `VETRO route ${rid}`);
  }

  // ---- listing and matching

  /** Every cable the token can see, with its end points (cached with the feature pages). */
  async cables(): Promise<Array<{ vetroId: string; id: string; label?: string; planId: number | null; start?: { vetroId: string; id: string; label?: string }; end?: { vetroId: string; id: string; label?: string }; lengthFt: number }>> {
    const c = this.c();
    const roles = await this.roles();
    if (!roles.cable.length) return [];
    const ctx = await this.ctx();
    const feats = await c.features({ layer_ids: roles.cable.map((l) => l.id), include_point_assignments: true });
    const pts = await c.byIds(feats.flatMap((f) => [f.start, f.end]).filter((x): x is string => !!x));
    const pById = new Map(pts.map((p) => [p.vetroId, p]));
    const lab = (f?: V3Feature) => (f && ctx.attrs.label ? plabel(f.properties[ctx.attrs.label]) : undefined);
    const pinfo = (vid: string | null) => {
      if (!vid) return undefined;
      const p = pById.get(vid);
      return { vetroId: vid, id: pid(p?.properties.ID) ?? vid, label: lab(p) };
    };
    return feats.map((f) => {
      const coords = lineCoords(f.geometry);
      return { vetroId: f.vetroId, id: pid(f.properties.ID) ?? f.vetroId, label: lab(f), planId: f.planId, start: pinfo(f.start), end: pinfo(f.end), lengthFt: coords ? round(polyline(coords).lengthFt, 1) : 0 };
    });
  }

  private summaries(list: Awaited<ReturnType<VetroV3Provider['cables']>>): RouteSummary[] {
    return list.map((x) => ({
      id: `vetro:${x.vetroId}`, name: `${x.id}${x.label ? ` (${x.label})` : ''}: ${x.start?.label ?? x.start?.id ?? '?'} to ${x.end?.label ?? x.end?.id ?? '?'}`,
      provider: 'vetro', aEnd: x.start?.label ?? x.start?.id ?? '', bEnd: x.end?.label ?? x.end?.id ?? '', lengthFt: x.lengthFt, structures: 0, cableName: x.id,
    }));
  }

  async listRoutes(query?: string): Promise<RouteSummary[]> {
    const q = textTokens(query);
    const all = this.summaries(await this.cables());
    if (!q.length) return all;
    return all.filter((s) => {
      const hay = textTokens(`${s.id} ${s.name} ${s.cableName} ${s.aEnd} ${s.bEnd}`).join(' ');
      return q.every((t) => hay.includes(t));
    });
  }

  async findRoutes(hint: RouteHint): Promise<RouteSummary[]> {
    const list = await this.cables();
    const out: RouteSummary[] = [];
    const sums = this.summaries(list);
    list.forEach((x, i) => {
      const pseudo = {
        id: `vetro:${x.vetroId}`, name: `${x.id} ${x.label ?? ''}`, provider: 'vetro', cable: { name: x.id, fiberType: '', helixFactorPct: 0 }, insidePlant: { ifcFt: 0 }, structures: [],
        aEnd: { id: x.start?.id ?? '', name: x.start?.label ?? x.start?.id ?? '' }, bEnd: { id: x.end?.id ?? '', name: x.end?.label ?? x.end?.id ?? '' }, sourceIds: { vetro: x.vetroId },
      } as unknown as PlantRoute;
      const m = scoreRoute(pseudo, hint);
      if (m.score < 0.05) return;
      const s = { ...sums[i], matchScore: m.score, matchWhy: `${m.why} (VETRO cable ${x.id}, ${x.start?.id ?? '?'} to ${x.end?.id ?? '?'})` } as RouteSummary;
      if (m.suggestDirection) {
        s.suggestDirection = m.suggestDirection;
        if (m.suggestDirection === 'B') s.matchWhy += `; or ask for vetro:${x.vetroId}:rev to build it from the other end`;
      }
      out.push(s);
    });
    return out.sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0));
  }

  /** A cable by its VETRO ID property or vetro_id. */
  async resolveCable(idOrVid: string): Promise<{ vetroId: string; id: string } | null> {
    const k = String(idOrVid).trim().replace(/^vetro:/, '').replace(/:rev$/, '');
    const list = await this.cables();
    const hit = list.find((x) => x.vetroId === k) ?? list.find((x) => x.id === k) ?? list.find((x) => x.id.toLowerCase() === k.toLowerCase());
    return hit ? { vetroId: hit.vetroId, id: hit.id } : null;
  }

  /**
   * Fiberpaths (circuits) through a cable, for a person or the AI to choose from, in the documented shapes:
   * `circuit_details` answers `[{ vetro_id, fiberpaths: [{ fiberpath_id, type, ID, attributes }] }]` (one entry per
   * requested feature) and `circuit_data` answers `[{ fiberpath_id, type, attributes, start_data, end_data }]`.
   * Splice connectivity is not inferred beyond what VETRO returns.
   */
  async fiberpathsThrough(cableVetroId: string): Promise<{ fiberpaths: V3Fiberpath[]; raw: { details: unknown; data: unknown }; note: string }> {
    const c = this.c();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(cableVetroId)) throw new Error('not a VETRO vetro_id');
    const details: any = await c.circuitDetails([cableVetroId]);
    const perFeature: any[] = Array.isArray(details) ? details : [];
    const paths = new Map<number, any>();
    for (const f of perFeature) for (const fp of Array.isArray(f?.fiberpaths) ? f.fiberpaths : []) if (Number.isInteger(fp?.fiberpath_id) && !paths.has(fp.fiberpath_id)) paths.set(fp.fiberpath_id, fp);
    const ids = [...paths.keys()];
    const data = ids.length ? await c.circuitData(ids) : [];
    const byId = new Map<number, any>(data.filter((d: any) => Number.isInteger(d?.fiberpath_id)).map((d: any) => [d.fiberpath_id, d]));
    const end = (e: any): V3CircuitEnd | null => {
      if (!e || typeof e !== 'object') return null;
      const o: V3CircuitEnd = { type: plain(e.type, 20) ?? '?' };
      if (typeof e.vetro_id === 'string') o.vetroId = e.vetro_id;
      const id = pid(e.ID);
      if (id) o.id = id;
      if (typeof e.port_number === 'number') o.port = e.port_number;
      const side = plain(e.side, 8);
      if (side) o.side = side;
      if (typeof e.fiber_number === 'number') o.fiber = e.fiber_number;
      if (typeof e.mappable_point_vetro_id === 'string') o.pointVetroId = e.mappable_point_vetro_id;
      const pt = pid(e.mappable_point_ID);
      if (pt) o.point = pt;
      return o;
    };
    return {
      fiberpaths: ids.map((id) => {
        const fp = paths.get(id);
        const d = byId.get(id);
        return { id, label: pid(fp?.ID), type: plain(fp?.type ?? d?.type, 40), start: end(d?.start_data), end: end(d?.end_data) };
      }),
      raw: { details, data },
      note: 'As returned by VETRO circuit_details and circuit_data; this adapter does not infer splice connectivity. To build the strand route, list its cables in order as vetro:path:<id1>,<id2>,...',
    };
  }
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function fmtVal(v: unknown, key = ''): string {
  if (typeof v === 'number') {
    const n = Number.isInteger(v) ? String(v) : String(round(v, 4));
    return /Pct$/.test(key) ? `${n}%` : /Ft/.test(key) ? `${n} ft` : n;
  }
  return JSON.stringify(v);
}

export type { Polyline };
