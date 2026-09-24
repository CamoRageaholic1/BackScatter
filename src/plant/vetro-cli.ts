/**
 * `bsx vetro ...`: check a VETRO v3 token and build routes from the live plant, printing every
 * attribute choice, default and assumption, so a manager can validate against the real network.
 * Owner: locate agent. Read-only: it calls only the allowlisted v3 read endpoints.
 *
 *   bsx vetro status                          GET /v3/settings (token check) and the provider settings
 *   bsx vetro layers                          layer id, label, feature_type, geom_type, attributes, and the attribute picks
 *   bsx vetro cables [query] [--json]         cables with their end points
 *   bsx vetro route <cable ID or vetro_id> [--rev] [--json]
 *                                             build the PlantRoute; structure table, then every default and assumption
 *   bsx vetro paths <cable ID or vetro_id> [--json]
 *                                             fiberpaths through the cable (circuit_details + circuit_data), as returned
 */
import type { PlantRoute } from '../contract.js';
import { buildCableModel } from './model.js';
import { fiberClassOf, fmt, nominalLambda } from './fiber.js';
import { classifyLayers, RATE, ROLES, VetroV3Provider, type V3ProviderOptions } from './providers/vetro-v3.js';

export const VETRO_USAGE = `bsx vetro status                              check the token (GET /v3/settings)
bsx vetro layers                              layers, feature types, attributes and the attribute picks
bsx vetro cables [query] [--json]             cables with their end points
bsx vetro route <cable ID or vetro_id> [--rev] [--json]
                                              build the route and show every default and assumption
bsx vetro paths <cable ID or vetro_id> [--json]
                                              fiberpaths through the cable, as VETRO returns them`;

export interface VetroCliIo extends V3ProviderOptions {
  out: (s: string) => void;
  provider?: VetroV3Provider;
}

function table(rows: string[][]): string {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => r.map((c, i) => (c ?? '').padEnd(w[i])).join('  ').trimEnd()).join('\n');
}

export function formatRoute(r: PlantRoute): string {
  const lam = nominalLambda(fiberClassOf(r.cable.fiberType, r.cable.spec));   // 1300 nm for a multimode cable
  const m = buildCableModel(r, { lambdaNm: lam });
  const rows: string[][] = [['#', 'structure', 'kind', 'span ft', 'type', 'ground ft', 'riser', 'slack', 'splice', 'marks in/out', 'cable', 'lat, lon']];
  m.structures.forEach((o) => {
    const s = o.s;
    const sp = s.splice ? `${s.splice.id}${s.splice.coilFtTotal !== undefined ? ` coil ${fmt(s.splice.coilFtTotal)} total` : ''}${s.splice.cableAfter ? ` -> ${s.splice.cableAfter.name}` : ''}${s.splice.reelAfter ? ` (${s.splice.reelAfter})` : ''}` : '';
    rows.push([
      String(o.i), s.id, s.kind, o.i ? fmt(s.spanFt, 1) : '', o.i ? s.spanType ?? '' : '', fmt(o.groundFt), s.riserFt ? fmt(s.riserFt) : '', s.slackFt ? fmt(s.slackFt) : '', sp,
      s.mark !== undefined || s.markOut !== undefined ? `${s.mark ?? '-'} / ${s.markOut ?? '-'}` : '', m.cables[o.section]?.name ?? '',
      typeof s.lat === 'number' ? `${s.lat.toFixed(6)}, ${(s.lon as number).toFixed(6)}` : '',
    ]);
  });
  const v: any = (r.meta as any)?.vetro ?? {};
  const lines = [
    `${r.id}: ${r.name}`,
    `${r.structures.length} structures, ${fmt(m.totalGroundFt)} ft ground, ${fmt(m.endCableFt)} ft sheath, ${fmt(m.totalFiberM, 1)} m fiber FDP to FDP at ${lam} nm`,
    `cables: ${m.cables.map((c) => `${c.name} (${c.fiberType}${c.count ? `, ${c.count}ct` : ''}, helix ${c.helixPct}%, sag ${c.sagPct}%, n ${c.n} ${c.nSource})`).join('; ')}`,
    `inside plant: IFC ${fmt(m.ifcFt)} ft, entrance coil ${fmt(m.entranceCoilFt)} ft${m.bIfcFt || m.bEntranceCoilFt ? `; B end IFC ${fmt(m.bIfcFt)} ft, coil ${fmt(m.bEntranceCoilFt)} ft` : ''}`,
    '',
    table(rows),
    '',
    'Attributes used:',
    ...(v.attributes ?? []).map((a: any) => `  ${a.key}: ${a.name ? `"${a.name}"` : '(none)'}  ${a.how}`),
    '',
    'Values not from VETRO (defaults and overrides):',
    ...((v.assumptions ?? []) as any[]).map((a) => `  ${a.what}: ${a.value}  (${a.source})`),
    '',
    'Warnings:',
    ...(((r.meta as any)?.importWarnings ?? []) as string[]).map((w) => `  - ${w}`),
  ];
  return lines.join('\n');
}

export async function runVetroCli(args: string[], io: VetroCliIo): Promise<number> {
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const pos = args.filter((a) => !a.startsWith('--'));
  const sub = pos[0];
  const json = flags.has('--json');
  const p = io.provider ?? new VetroV3Provider(io);
  const out = io.out;
  if (!sub || sub === 'help') {
    out(VETRO_USAGE);
    return sub ? 0 : 1;
  }
  if (!p.ready) {
    out(p.status);
    return 2;
  }
  try {
    if (sub === 'status') {
      const s: any = await p.client!.settings();
      const r = RATE[p.cfg!.tokenClass];
      if (json) out(JSON.stringify({ ok: true, settings: s, tokenClass: p.cfg!.tokenClass, budget: r, baseUrl: p.cfg!.baseUrl.origin }, null, 2));
      else {
        out(`VETRO v3 token OK at ${p.cfg!.baseUrl.origin}.`);
        out(`  preferred unit: ${s?.preferred_unit ?? '?'} (the adapter always asks for unit=imperial)   currency: ${s?.preferred_currency ?? '?'}`);
        out(`  token class: ${p.cfg!.tokenClass}, client budget ${r.max} requests per ${r.windowMs / 1000} s; snap ${p.cfg!.snapFt} ft; page limit ${p.cfg!.pageLimit}`);
        out(`  next: bsx vetro layers`);
      }
      return 0;
    }
    if (sub === 'layers') {
      const layers = await p.client!.layers();
      const picks = await p.attributePicks();
      if (json) {
        out(JSON.stringify({ layers, roles: Object.fromEntries(Object.entries(classifyLayers(layers, p.cfg?.layers ?? {})).map(([k, v]) => [k, v.map((l) => l.id)])), missing: await p.missingRoles(), attributes: picks }, null, 2));
        return 0;
      }
      out(table([['id', 'label', 'feature_type', 'geom_type', 'attributes'], ...layers.map((l) => [String(l.id), l.label, l.featureType || '(null)', l.geomType ?? 'null', Object.keys(l.attributes).join(', ')])]));
      out('');
      const roles = await p.roles();
      out('Layers used for (by feature_type, or VETRO_LAYERS):');
      for (const r of ROLES) if (r !== 'bridge' && r !== 'service') out(`  ${r.padEnd(8)} ${roles[r].length ? roles[r].map((l) => `${l.id} ${l.label}`).join(', ') : '(none)'}`);
      for (const m of await p.missingRoles()) out(`  - ${m}`);
      // feature_type is nullable (API Reference, layer model): such layers are never matched by type
      const untyped = layers.filter((l) => !l.featureType);
      if (untyped.length) out(`  - ${untyped.length} layer${untyped.length > 1 ? 's have' : ' has'} no feature_type (${untyped.slice(0, 8).map((l) => `${l.id} ${l.label}`).join(', ')}${untyped.length > 8 ? ', ...' : ''}); if one holds poles, slack loops, closures or ducts, assign it with VETRO_LAYERS.`);
      out('');
      out('Attribute picks (override any with VETRO_ATTRS, e.g. {"slackLength":"Slack Length"}):');
      for (const a of picks) out(`  ${a.key}: ${a.name ? `"${a.name}"` : '(none)'}  ${a.how}${a.candidates.length > 1 || (!a.name && a.candidates.length) ? `  [${a.candidates.join(', ')}]` : ''}`);
      return 0;
    }
    if (sub === 'cables') {
      const list = await p.cables();
      const q = (pos[1] ?? '').toLowerCase();
      const hits = q ? list.filter((c) => `${c.id} ${c.label ?? ''} ${c.start?.id ?? ''} ${c.end?.id ?? ''}`.toLowerCase().includes(q)) : list;
      if (json) out(JSON.stringify(hits, null, 2));
      else out(table([['cable ID', 'vetro_id', 'from', 'to', 'length ft', 'plan'], ...hits.map((c) => [c.id, c.vetroId, c.start?.id ?? '?', c.end?.id ?? '?', fmt(c.lengthFt), String(c.planId ?? '')])]));
      return 0;
    }
    if (sub === 'route' || sub === 'paths') {
      const which = pos[1];
      if (!which) {
        out(`bsx vetro ${sub} needs a cable ID or vetro_id`);
        return 1;
      }
      const c = await p.resolveCable(which);
      if (!c) {
        out(`No VETRO cable "${which}" (by ID property or vetro_id). Try: bsx vetro cables ${which}`);
        return 1;
      }
      if (sub === 'paths') {
        const r = await p.fiberpathsThrough(c.vetroId);
        const endText = (e: (typeof r.fiberpaths)[number]['start']) =>
          // equipment ends have a port and side a / b; cable ends a fiber number and side start / end (API Reference models)
          !e ? '?' : `${e.type}${e.id ? ` ${e.id}` : ''}${e.port !== undefined ? ` port ${e.port}${e.side ? e.side : ''}` : ''}${e.fiber !== undefined ? ` fiber ${e.fiber}${e.side ? ` (${e.side})` : ''}` : ''}${e.point ? ` at ${e.point}` : ''}`;
        out(json ? JSON.stringify(r, null, 2) : [
          `Fiberpaths through ${c.id} (${c.vetroId}): ${r.fiberpaths.length}`,
          ...r.fiberpaths.map((f) => `  ${f.id}${f.label ? ` ${f.label}` : ''}${f.type ? ` (${f.type})` : ''}: ${endText(f.start)} to ${endText(f.end)}`),
          r.note,
        ].join('\n'));
        return 0;
      }
      const route = await p.getRoute(`vetro:${c.vetroId}${flags.has('--rev') ? ':rev' : ''}`);
      out(json ? JSON.stringify(route, null, 2) : formatRoute(route));
      return 0;
    }
    out(`Unknown: bsx vetro ${sub}\n\n${VETRO_USAGE}`);
    return 1;
  } catch (e) {
    out(`VETRO: ${(e as Error).message}`);
    return 1;
  }
}
