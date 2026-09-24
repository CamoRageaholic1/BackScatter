// A FAKE VETRO FiberMap Integrations API v3 for tests. It implements only the documented read endpoints
// (docs/vetro-api-notes.md) with the documented shapes, over FICTIONAL plant: PlantRoutes from this repo
// (the Harrow Ridge example, the Backscatter scenarios) turned into VETRO-shaped features. Nothing here
// is a real VETRO response; it is the contract the adapter is written against.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { PlantRoute } from '../src/contract.js';
import { EARTH_R_FT } from '../src/plant/geo.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export const FAKE_TOKEN = 'fake-v3-TOKEN-4b9e1d77c2';
export const L = { cable: 101, pole: 102, slack: 103, np: 104, closure: 105, duct: 106, co: 107 };

/** `available_attributes` metadata in the documented shape (no data type field; html_element / html_input_type). */
function meta(kind: 'number' | 'text' | 'select', i: number, permitted: string[] | null = null) {
  return {
    id: i, default_value: null, display_order: i, is_required: false, maximum: null, minimum: kind === 'number' ? 0 : null, source_layer_id: null,
    html_element: kind === 'select' ? 'select' : 'input', html_input_type: kind === 'number' ? 'number' : kind === 'text' ? 'text' : null, permitted_values: permitted,
  };
}

export function fakeLayers(o: { extraSlackAttr?: boolean } = {}) {
  let n = 0;
  const t = (type: string) => (type === 'number' ? meta('number', ++n) : type === 'select' ? meta('select', ++n, ['Handhole', 'Manhole', 'Vault', 'Cabinet', 'Pedestal']) : meta('text', ++n));
  const common = { category_id: null, mappable: true, created_time: null, last_modified_time: null, description: null };
  return [
    { id: L.cable, label: 'Fiber Cable', feature_type: 'fiber_cable', geom_type: 'LineString', available_attributes: { ID: t('string'), Name: t('string'), 'Fiber Count': t('number'), 'Cable Type': t('string') } },
    { id: L.pole, label: 'Poles', feature_type: 'pole', geom_type: 'Point', available_attributes: { ID: t('string'), 'Footage In': t('number'), 'Footage Out': t('number'), Owner: t('string') } },
    { id: L.slack, label: 'Slack Loops', feature_type: 'slack_loop', geom_type: 'Point', available_attributes: { ID: t('string'), 'Slack Length': t('number'), ...(o.extraSlackAttr ? { 'Loop Length': t('number') } : {}) } },
    { id: L.np, label: 'Network Points', feature_type: 'network_point', geom_type: 'Point', available_attributes: { ID: t('string'), Name: t('string'), 'Point Type': t('select'), 'Footage In': t('number'), 'Footage Out': t('number') } },
    { id: L.closure, label: 'Splice Closures', feature_type: 'equipment_splice_closure', geom_type: null, available_attributes: { ID: t('string') } },
    { id: L.duct, label: 'Conduit', feature_type: 'duct', geom_type: 'LineString', available_attributes: { ID: t('string') } },
    { id: L.co, label: 'Central Offices', feature_type: 'chief_office', geom_type: 'Point', available_attributes: { ID: t('string'), Name: t('string'), 'Footage In': t('number'), 'Footage Out': t('number') } },
  ].map((l) => ({ ...common, ...l }));
}

export const feat = (geometry: any, properties: any, x: any) => ({ type: 'Feature', geometry, properties, 'x-vetro': x });
export const pt = (lon: number, lat: number) => ({ type: 'Point', coordinates: [lon, lat] });

/** vetro_id generator (uuid shaped, clearly fake). */
export function vids(prefix = '0000fake'): () => string {
  let n = 0;
  return () => `${prefix}-0000-4000-8000-${String(++n).padStart(12, '0')}`;
}

/** Structures laid out due east from a start point with the route's own spans (for routes drawn only schematically). */
export function straightCoords(route: PlantRoute, start: [number, number]): Array<[number, number]> {
  const ftPerDegLat = (Math.PI / 180) * EARTH_R_FT;
  const out: Array<[number, number]> = [];
  let lon = start[0];
  for (const s of route.structures) {
    lon += s.spanFt / (ftPerDegLat * Math.cos((start[1] * Math.PI) / 180));
    out.push([lon, start[1]]);
  }
  return out;
}

export interface RouteAsVetro { features: any[]; cable: string; byStruct: Map<string, string> }

/**
 * One cable from A to B: a point feature per structure (poles, network points, a chief office for the hut),
 * a slack loop next to each structure that stores slack, a splice closure (no geometry, parent = its
 * structure) per splice, a duct over each run of UG spans, and the cable with its point assignments.
 */
export function routeToVetro(route: PlantRoute, o: {
  planId: number; vid: () => string; cableId: string; cableProps?: Record<string, unknown>;
  coords?: Array<[number, number]>; digitizedBtoA?: boolean; loopByParent?: string[]; materialTemplateId?: number;
}): RouteAsVetro {
  const S = route.structures;
  const xy = o.coords ?? S.map((s) => [s.lon as number, s.lat as number] as [number, number]);
  const features: any[] = [];
  const byStruct = new Map<string, string>();
  S.forEach((s, i) => {
    const v = o.vid();
    byStruct.set(s.id, v);
    const [lon, lat] = xy[i];
    const marks = { 'Footage In': s.mark ?? null, 'Footage Out': s.markOut ?? null };
    const x = { vetro_id: v, plan_id: o.planId };
    if (s.kind === 'hut') features.push(feat(pt(lon, lat), { ID: s.id, Name: s.label ?? s.id, ...marks }, { ...x, layer_id: L.co, feature_type: 'chief_office' }));
    else if (s.kind === 'pole') features.push(feat(pt(lon, lat), { ID: s.id, Owner: 'Fictional Power', ...marks }, { ...x, layer_id: L.pole, feature_type: 'pole' }));
    else {
      const type = s.kind === 'cabinet' ? 'Cabinet' : s.kind === 'manhole' ? 'Manhole' : s.kind === 'vault' ? 'Vault' : s.kind === 'pedestal' ? 'Pedestal' : 'Handhole';
      features.push(feat(pt(lon, lat), { ID: s.id, Name: s.label ?? s.id, 'Point Type': type, ...marks }, { ...x, layer_id: L.np, feature_type: 'network_point' }));
    }
    if (s.slackFt) {
      const props = { ID: `SL-${s.id}`, 'Slack Length': s.slackFt, 'Loop Length': 0 };
      if (o.loopByParent?.includes(s.id)) features.push(feat(null, props, { vetro_id: o.vid(), layer_id: L.slack, plan_id: o.planId, feature_type: 'slack_loop', parent_vetro_id: v }));
      else features.push(feat(pt(lon + 0.00001, lat + 0.000012), props, { vetro_id: o.vid(), layer_id: L.slack, plan_id: o.planId, feature_type: 'slack_loop' }));
    }
    if (s.splice) features.push(feat(null, { ID: s.splice.id }, { vetro_id: o.vid(), layer_id: L.closure, plan_id: o.planId, feature_type: 'equipment_splice_closure', parent_vetro_id: v }));
  });
  const ducts: string[] = [];
  for (let i = 1; i < S.length; i++) {
    if (S[i].spanType !== 'ug' || (i > 1 && S[i - 1].spanType === 'ug')) continue;
    let j = i;
    while (j + 1 < S.length && S[j + 1].spanType === 'ug') j++;
    const v = o.vid();
    ducts.push(v);
    features.push(feat({ type: 'LineString', coordinates: xy.slice(i - 1, j + 1) }, { ID: `D-${o.cableId}-${ducts.length}` }, { vetro_id: v, layer_id: L.duct, plan_id: o.planId, feature_type: 'duct' }));
  }
  const cable = o.vid();
  const line = o.digitizedBtoA ? [...xy].reverse() : xy;
  features.push(feat({ type: 'LineString', coordinates: line }, { ID: o.cableId, Name: route.name, ...(o.cableProps ?? {}) }, {
    vetro_id: cable, layer_id: L.cable, plan_id: o.planId, feature_type: 'fiber_cable',
    start_point_vetro_id: byStruct.get(S[0].id), end_point_vetro_id: byStruct.get(S[S.length - 1].id), parent_line_vetro_ids: ducts,
    ...(o.materialTemplateId !== undefined ? { material_template_id: o.materialTemplateId } : {}),
  }));
  return { features, cable, byStruct };
}

export interface Seen { method: string; path: string; query: string; body: string }

export interface FakeVetro {
  base: string;
  seen: Seen[];
  opts: { extraSlackAttr: boolean; fail429: number; echo500: boolean };
  features: any[];
  circuits: { details: (vetroIds: string[]) => unknown; data: (fiberpathIds: unknown[]) => unknown };
  materials: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startFakeVetro(features: any[], token = FAKE_TOKEN): Promise<FakeVetro> {
  const seen: Seen[] = [];
  const fake: FakeVetro = {
    base: '', seen, features,
    opts: { extraSlackAttr: false, fail429: 0, echo500: false },
    circuits: { details: (ids) => ids.map((v) => ({ vetro_id: v, fiberpaths: [] })), data: () => [] },
    materials: [],
    close: async () => undefined,
  };
  const send = (res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const list = (q: URLSearchParams, k: string): string[] | null => {
    const v = q.get(k);
    return v === null ? null : v.split(',').filter(Boolean);
  };
  async function handler(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? '/', 'http://x');
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method ?? '', path: u.pathname, query: (req.url ?? '').split('?')[1] ?? '', body });
    if (req.headers.token !== token) return send(res, 401, { error: 'invalid token' });
    if (fake.opts.echo500 && u.pathname === '/v3/settings') return send(res, 500, { message: `internal error for token ${req.headers.token}` });
    if (fake.opts.fail429 > 0 && u.pathname === '/v3/settings') {
      fake.opts.fail429--;
      return send(res, 429, { message: 'slow down' }, { 'retry-after': '3' });
    }
    const route = `${req.method} ${u.pathname}`;
    if (route === 'GET /v3/settings') return send(res, 200, { preferred_unit: 'metric', preferred_currency: 'USD' });
    if (route === 'GET /v3/layers') return send(res, 200, { layers: fakeLayers({ extraSlackAttr: fake.opts.extraSlackAttr }), categories: [] });
    if (route === 'GET /v3/plans') {
      const plans = [...new Set(features.map((f) => f['x-vetro'].plan_id))].map((id) => ({ id, label: `Plan ${id} (fictional)`, project_id: 1 }));
      return send(res, 200, { projects: [{ id: 1, label: 'Fictional' }], plans });
    }
    if (route === 'GET /v3/features/query') {
      const q = u.searchParams;
      if (q.get('unit') !== 'imperial') return send(res, 400, { message: 'fake server expects unit=imperial from this client' });
      const plans = list(q, 'plan_ids')?.map(Number);
      const lays = list(q, 'layer_ids')?.map(Number);
      const ids = list(q, 'included_vetro_ids');
      const idSet = ids ? new Set(ids) : null;
      let out = features.filter((f) => (!plans || plans.includes(f['x-vetro'].plan_id)) && (!lays || lays.includes(f['x-vetro'].layer_id)) && (!idSet || idSet.has(f['x-vetro'].vetro_id)));
      out = out.map((f) => {
        const x = { ...f['x-vetro'] };
        if (q.get('include_point_assignments') !== 'true') {
          delete x.start_point_vetro_id;
          delete x.end_point_vetro_id;
        }
        if (q.get('include_line_nesting') !== 'true') delete x.parent_line_vetro_ids;
        return { ...f, 'x-vetro': x };
      });
      const offset = Number(q.get('offset') ?? 0);
      const limit = Math.min(50000, Number(q.get('limit') ?? 100));
      return send(res, 200, out.slice(offset, offset + limit));
    }
    const mat = /^GET \/v3\/features\/templates\/material\/([0-9,]+)$/.exec(route);
    if (mat) {
      const ids = mat[1].split(',').map(Number);
      const found = ids.map((id) => fake.materials.find((m) => m.id === id));
      if (found.some((m) => !m)) return send(res, 404, { error: 'material template not found' });
      return send(res, 200, found);
    }
    if (route === 'POST /v3/network/circuit_details') return send(res, 200, fake.circuits.details(JSON.parse(body || '{}').vetro_ids ?? []));
    if (route === 'POST /v3/network/circuit_data') return send(res, 200, fake.circuits.data(JSON.parse(body || '{}').fiberpath_ids ?? []));
    if (route === 'POST /v3/network/terminals') return send(res, 200, Object.fromEntries((JSON.parse(body || '{}').vetro_ids ?? []).map((v: string) => [v, []])));
    return send(res, 404, { message: 'the fake knows only the documented read endpoints' });
  }
  const server: Server = createServer((q, r) => void handler(q, r));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const a = server.address();
  fake.base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}
