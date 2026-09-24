/**
 * Backscatter provider: the eight Backscatter training scenarios (fictional Maine plant, Northline Fiber)
 * as PlantRoutes. Owner: locate agent.
 *
 * scenarioToRoute() is a faithful translation of the Backscatter route model (BSRoute.layout):
 *   helixFactorPct = efl x 100, sagPct = sag x 100, group index per wavelength from the engine's fiber
 *   table for the cable's fiber type, IFC and entrance coil, every structure with its span, span type,
 *   riser, slack, splice coils, reel changes, fiber-type changes and patch points, x/y from the layout,
 *   and ONLY the jacket marks the as-built shows (scenario.marksShownAt). Faults are not copied: a route
 *   is the as-built, not the answer.
 */
import type { PlantProvider, PlantRoute, RouteHint, RouteStructure, RouteSummary, StructureKind } from '../../contract.js';
import { BSEngine, BSRoute, BS_SCENARIOS } from '../../engine.js';
import { rankRoutes, routeMatchesQuery, summarize } from '../match.js';
import { validateRoute } from '../schema.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const KINDS: ReadonlySet<string> = new Set(['hut', 'pole', 'handhole', 'manhole', 'vault', 'cabinet', 'pedestal', 'building', 'other']);

function giFor(type: string | undefined): Record<number, number> {
  const t = (BSEngine.FIBER_TYPES && type && BSEngine.FIBER_TYPES[type]) || null;
  const n = t ? t.n : BSEngine.DEFAULT_IOR;
  const out: Record<number, number> = {};
  for (const k of Object.keys(n)) out[Number(k)] = n[k];
  return out;
}

function strandList(v: unknown): string {
  if (v === 'all') return 'all strands';
  if (!Array.isArray(v) || !v.length) return '';
  const a = [...v].map(Number).sort((x, y) => x - y);
  const parts: string[] = [];
  let s = a[0];
  let p = a[0];
  for (let i = 1; i <= a.length; i++) {
    if (i < a.length && a[i] === p + 1) {
      p = a[i];
      continue;
    }
    parts.push(s === p ? `${s}` : `${s}-${p}`);
    if (i < a.length) {
      s = a[i];
      p = a[i];
    }
  }
  return `strand${a.length > 1 ? 's' : ''} ${parts.join(', ')}`;
}

function markTolFromSpec(spec: string | undefined): number | undefined {
  const m = /tolerance\s*\+\/-\s*([\d.]+)\s*%/i.exec(spec ?? '');
  return m ? Number(m[1]) : undefined;
}

export function scenarioToRoute(scn: any): PlantRoute {
  const L = BSRoute.layout(scn);
  const c = scn.cable || {};
  const hut = scn.hut || {};
  const shown = new Set<string>(scn.marksShownAt || []);
  const reelsById: Record<string, any> = {};
  for (const r of scn.reels || []) reelsById[r.id] = r;
  const r0 = (scn.reels && scn.reels[0]) || null;
  const fiberType = c.fiberType || 'G652D';

  const structures: RouteStructure[] = L.structures.map((o: any, i: number) => {
    const raw = scn.structures[i] || {};
    const kind: StructureKind = KINDS.has(o.kind) ? o.kind : 'other';
    const st: RouteStructure = { id: o.id, kind, spanFt: i === 0 ? 0 : o.spanFt, source: { provider: 'backscatter', id: `${scn.id}:${o.id}` } };
    if (o.label && o.label !== o.id) st.label = o.label;
    const notes: string[] = [];
    if (i > 0) {
      st.spanType = o.spanType === 'aerial' ? 'aerial' : 'ug';
      if (o.spanType === 'bridge') notes.push('span arriving is in conduit on the bridge');
      if (typeof raw.spanCableFt === 'number') st.spanCableFt = raw.spanCableFt;
      if (o.riserFt > 0) st.riserFt = o.riserFt;
      if (o.slackFt > 0) st.slackFt = o.slackFt;
      if (raw.splice && o.splice) {
        const sp = raw.splice;
        const splice: NonNullable<RouteStructure['splice']> = { id: o.splice.id, coilFtEachSide: o.splice.coilFt }; // Backscatter stores coilFt on each side of the case
        if (sp.reelAfter) {
          splice.reelAfter = sp.reelAfter;
          const r = reelsById[sp.reelAfter] || {};
          const dir = (sp.markDir != null ? sp.markDir : r.markDir) === -1 ? -1 : 1;
          splice.markDir = dir;
          if (shown.has(o.id)) splice.markStart = o.splice.markStartAfter;
        }
        if (sp.fiberTypeAfter && sp.fiberTypeAfter !== o.splice.fiberTypeBefore) {
          splice.fiberTypeAfter = sp.fiberTypeAfter;
          splice.groupIndexAfter = giFor(sp.fiberTypeAfter);
        }
        if (sp.note) splice.note = sp.note;
        st.splice = splice;
      }
    }
    if (raw.patch) {
      st.patch = true;
      notes.push(`${raw.patch.label || 'patch panel'} (${strandList(raw.patch.strands)})`);
    }
    if (raw.terminate) notes.push(`${strandList(raw.terminate.strands)} terminate here (${raw.terminate.label || 'panel'})`);
    if (raw.end && i === L.structures.length - 1) notes.push(`far end: ${raw.end.label || 'panel'}`);
    if (raw.note) notes.push(raw.note);
    if (notes.length) st.note = notes.join('; ');
    if (shown.has(o.id)) {
      if (o.mark != null) st.mark = o.mark;
      if (o.markOut != null) st.markOut = o.markOut;
    }
    st.x = o.x;
    st.y = o.y;
    return st;
  });

  const last = L.structures[L.structures.length - 1];
  const route: PlantRoute = {
    id: `bs:${scn.id}`,
    name: `${scn.title}: ${hut.name || structures[0].id} to ${last.label || last.id} (${scn.town}, fictional)`,
    provider: 'backscatter',
    sourceIds: { scenario: scn.id },
    cable: {
      name: c.name || 'cable',
      fiberType,
      count: c.count,
      helixFactorPct: Math.round((typeof c.efl === 'number' ? c.efl : 0.006) * 100 * 1e9) / 1e9,
      sagPct: Math.round((typeof c.sag === 'number' ? c.sag : 0.004) * 100 * 1e9) / 1e9,
      groupIndex: giFor(fiberType),
      spec: c.spec,
      markTolPct: markTolFromSpec(c.spec),
      reel: r0 ? { id: r0.id, markStart: shown.has(structures[0].id) ? r0.markStart : undefined, markDir: r0.markDir === -1 ? -1 : 1 } : undefined,
    },
    insidePlant: { ifcFt: hut.ifcFt || 0, entranceCoilFt: (hut.entranceSplice && hut.entranceSplice.coilFt) || 0 },
    structures,
    aEnd: { id: structures[0].id, name: hut.name || structures[0].id },
    bEnd: { id: last.id, name: last.label || last.id },
    meta: {
      fictional: true,
      operator: 'Northline Fiber (fictional)',
      town: scn.town,
      county: scn.county,
      backscatter: { scenarioId: scn.id, title: scn.title, launchCableM: scn.launchCableM, ideal: scn.ideal, farEndShot: !!scn.farEndShot, startSettings: scn.startSettings },
    },
  };
  if (hut.ifcType && hut.ifcType !== fiberType) route.insidePlant.groupIndex = giFor(hut.ifcType);
  if (route.cable.markTolPct === undefined) delete route.cable.markTolPct;
  if (route.cable.reel && route.cable.reel.markStart === undefined) delete route.cable.reel.markStart;
  return route;
}

export class BackscatterProvider implements PlantProvider {
  readonly name = 'backscatter';
  readonly ready = true;
  private routes: PlantRoute[] | null = null;

  get status(): string {
    return `${BS_SCENARIOS.length} Backscatter training routes (fictional Maine plant, Northline Fiber).`;
  }

  private all(): PlantRoute[] {
    if (!this.routes) this.routes = BS_SCENARIOS.map((s) => validateRoute(scenarioToRoute(s), `Backscatter scenario ${s.id}`));
    return this.routes;
  }

  async listRoutes(query?: string): Promise<RouteSummary[]> {
    return this.all().filter((r) => routeMatchesQuery(r, query)).map(summarize);
  }

  async getRoute(id: string): Promise<PlantRoute> {
    const key = String(id).trim().replace(/^bs:/, '');
    const r = this.all().find((x) => x.id === `bs:${key}`);
    if (!r) throw new Error(`No Backscatter route "${id}". Known: ${this.all().map((x) => x.id).join(', ')}.`);
    return structuredClone(r);
  }

  async findRoutes(hint: RouteHint): Promise<RouteSummary[]> {
    return rankRoutes(this.all(), hint);
  }
}
