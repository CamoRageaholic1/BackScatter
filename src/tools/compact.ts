/**
 * Compact, model-sized views of traces, routes and locate results.
 * Budget: every tool output stays well under ~1,500 tokens so a 20B model keeps its context for reasoning.
 */
import type { FaultPick, LocateResult, PlantRoute, RouteStructure, RouteSummary, TraceEvent } from '../contract.js';
import type { StoredTrace } from '../store.js';
import { cleanList, cleanText, round, untrustedBlock } from './sanitize.js';
import type { LocateFaultOutcome, LocateOutcome } from './service.js';
import { routeGround, routeLengthFt } from './service.js';

export const MAX_EVENTS = 24;

export function compactEvent(e: TraceEvent): Record<string, unknown> {
  const o: Record<string, unknown> = { id: e.id, src: e.source, type: e.type, x_m: round(e.xM, 1) };
  if (e.lossDb !== null && e.lossDb !== undefined) o.loss_db = round(e.lossDb, 2);
  if (e.reflDb !== null && e.reflDb !== undefined) o.refl_db = round(e.reflDb, 1);
  if (e.saturated) o.saturated = true;
  if (e.role) o.marked_by_hand_as = e.role;
  const flags = cleanList(e.flags, 4, 40);
  if (flags.length) o.flags = flags;
  return o;
}

export function compactTrace(s: StoredTrace, fault: FaultPick | null): { summary: string; data: Record<string, unknown> } {
  const t = s.trace;
  const m = t.meta;
  const events = t.events ?? [];
  const shown = events.slice(0, MAX_EVENTS).map(compactEvent);
  const data: Record<string, unknown> = {
    trace_id: t.id,
    file: {
      wavelength_nm: m.wavelengthNm,
      pulse_ns: m.pulseNs,
      ior_in_file: round(m.ior, 5),
      range_m: round(m.rangeM, 0),
      spacing_m: round(m.spacingM, 3),
      averages: m.averages,
    },
    untrusted_file_text: untrustedBlock(
      { cable_id: m.cableId, fiber_id: m.fiberId, location_a: m.locationA, location_b: m.locationB, operator: m.operator, comment: m.comment, supplier: m.supplier, date: m.dateIso },
      100,
    ),
    end_m: round(t.endM, 1),
    total_loss_db: round(t.totalLossDb, 2),
    launch: { detected: !!t.launch?.detected, x_m: round(t.launch?.xM ?? null, 1) },
    events: shown,
  };
  if (events.length > shown.length) data.events_omitted = events.length - shown.length;
  if (t.labels?.length) {
    data.marked_by_hand = {
      note: 'A person labeled these events; the analysis uses the labels (loss limits, launch, far end, fault, calibration). Do not second-guess them.',
      events: t.labels.map((l) => ({ event_id: l.eventId, as: l.role, engine_type: l.engineType, x_m: round(l.xM, 1) })),
    };
  }
  if (fault) {
    data.preliminary_fault_pick = {
      note: 'Picked from the trace alone, without the as-built. locate_fault refines it against the route (far-end equipment, dissimilar-fiber splices, launch).',
      event_id: fault.event.id,
      type: fault.event.type,
      x_m: round(fault.event.xM, 1),
      why: cleanText(fault.why, 200),
    };
    const alts = (fault.alternatives ?? []).slice(0, 3).map((a) => ({ event_id: a.event.id, x_m: round(a.event.xM, 1), why: cleanText(a.why, 120) }));
    if (alts.length) data.fault_alternatives = alts;
  }
  const warnings = cleanList(t.warnings, 6, 160);
  if (warnings.length) data.warnings = warnings;
  const parts = [
    `Trace ${t.id}: ${m.wavelengthNm} nm, ${m.pulseNs} ns pulse, IOR ${round(m.ior, 4)} set on the unit, ${events.length} events.`,
    t.endM !== null ? `Fiber end or break at ${round(t.endM, 1)} m display distance.` : 'No fiber end found.',
    t.launch?.detected ? `Launch cable detected, ends at ${round(t.launch.xM, 1)} m.` : 'No launch cable detected.',
    fault ? `Preliminary fault pick (trace only, no as-built): ${fault.event.type} event ${fault.event.id} at ${round(fault.event.xM, 1)} m.` : 'No fault event suggested.',
    'Next: call locate_fault with this trace_id.',
  ];
  return { summary: parts.join(' '), data };
}

export function compactRouteSummary(r: RouteSummary): Record<string, unknown> {
  const o: Record<string, unknown> = {
    route_id: r.id,
    name: cleanText(r.name, 80),
    provider: r.provider,
    a_end: cleanText(r.aEnd, 60),
    b_end: cleanText(r.bEnd, 60),
    length_ft: round(r.lengthFt, 0),
    structures: r.structures,
    cable: cleanText(r.cableName, 60),
  };
  if (r.matchScore !== undefined) o.score = round(r.matchScore, 3);
  if (r.matchWhy) o.why = cleanText(r.matchWhy, 140);
  return o;
}

function keyStructure(s: RouteStructure, i: number, last: number): number {
  if (i === 0 || i === last) return 100;
  if (s.splice) return 90;
  if (s.kind !== 'pole') return 80;
  if (s.patch) return 75;
  if ((s.riserFt ?? 0) > 0) return 50;
  if ((s.slackFt ?? 0) > 0) return 40;
  if (s.mark !== null && s.mark !== undefined) return 10;
  return 0;
}

export const MAX_KEY_STRUCTURES = 40;

export function compactRoute(route: PlantRoute): { summary: string; data: Record<string, unknown> } {
  const g = routeGround(route);
  const last = route.structures.length - 1;
  const scored = route.structures.map((s, i) => ({ s, i, k: keyStructure(s, i, last) })).filter((x) => x.k > 0);
  scored.sort((a, b) => b.k - a.k || a.i - b.i);
  const keep = scored.slice(0, MAX_KEY_STRUCTURES).sort((a, b) => a.i - b.i);
  const key = keep.map(({ s }) => {
    const o: Record<string, unknown> = { id: s.id, kind: s.kind, ground_ft: round(g.get(s.id)?.groundFt ?? null, 0) };
    if (s.label && s.label !== s.id) o.label = cleanText(s.label, 60);
    if (s.riserFt) o.riser_ft = s.riserFt;
    if (s.slackFt) o.slack_ft = s.slackFt;
    if (s.splice) o.splice = cleanText(s.splice.id, 30);
    if (s.patch) o.patch = true;
    if (s.mark !== null && s.mark !== undefined) o.mark = s.mark;
    return o;
  });
  const lengthFt = routeLengthFt(route);
  const data: Record<string, unknown> = {
    route_id: route.id,
    name: cleanText(route.name, 80),
    provider: route.provider,
    a_end: { id: route.aEnd.id, name: cleanText(route.aEnd.name, 60) },
    b_end: { id: route.bEnd.id, name: cleanText(route.bEnd.name, 60) },
    length_ft: round(lengthFt, 0),
    structures_total: route.structures.length,
    cable: {
      name: cleanText(route.cable.name, 80),
      fiber_type: cleanText(route.cable.fiberType, 20),
      count: route.cable.count,
      helix_factor_pct: route.cable.helixFactorPct,
      helix_tol_pct: route.cable.helixTolPct ?? 0.3,
      sag_pct: route.cable.sagPct ?? 0.15,
      group_index: route.cable.groupIndex ?? null,
    },
    inside_plant_ft: route.insidePlant?.ifcFt ?? 0,
    key_structures: key,
  };
  if (scored.length > keep.length) data.key_structures_omitted = scored.length - keep.length;
  const summary =
    `Route ${route.id} (${cleanText(route.name, 60)}): ${cleanText(route.aEnd.name, 40)} to ${cleanText(route.bEnd.name, 40)}, ` +
    `${round(lengthFt, 0)} ft of ground, ${route.structures.length} structures, ${cleanText(route.cable.fiberType, 20)} cable with a ${route.cable.helixFactorPct}% helix factor. ` +
    `Use locate_fault or locate_event for distances; do not compute them from this list.`;
  return { summary, data };
}

function mathLines(r: LocateResult, max = 16): string[] {
  return (r.corrections ?? []).slice(0, max).map((c) => {
    const v = typeof c.value === 'number' && Number.isFinite(c.value) ? round(c.value, Math.abs(c.value) >= 100 ? 1 : 3) : c.value;
    const note = c.note ? ` (${cleanText(c.note, 110)})` : '';
    return cleanText(`${c.step}: ${v} ${c.unit}${note}`, 180);
  });
}

export function answerOf(route: PlantRoute, r: LocateResult): Record<string, unknown> {
  const w = r.where;
  const o: Record<string, unknown> = {
    where: w.kind,
    span_from: w.spanFrom,
    span_to: w.spanTo,
    offset_ft: round(w.offsetFt, 0),
  };
  if (w.structure) o.structure = w.structure;
  if (w.inStorageAt) o.in_storage_at = w.inStorageAt;
  if (w.part) o.part = w.part;
  if (w.knownElement) o.known_element = { structure: w.knownElement.structureId, kind: w.knownElement.kind, label: cleanText(w.knownElement.label, 60), delta_ft: round(w.knownElement.deltaFt, 0) };
  o.ground_ft_from_a = round(r.groundFt, 0);
  o.cable_ft = round(r.cableFt, 0);
  o.fiber_m = round(r.fiberM, 1);
  o.plus_minus_ft = { minus: round(r.uncertaintyFt?.minus, 0), plus: round(r.uncertaintyFt?.plus, 0) };
  if (r.searchWindow) o.search = { from: r.searchWindow.fromStructure, to: r.searchWindow.toStructure };
  if (r.nearestMark) {
    o.jacket_mark = {
      near_structure: r.nearestMark.structureId,
      mark_there: r.nearestMark.mark,
      expected_mark_at_fault: r.nearestMark.expectedMarkAtFault,
      delta_ft: round(r.nearestMark.deltaFt, 0),
    };
    if (r.nearestMark.reel) (o.jacket_mark as Record<string, unknown>).reel = cleanText(r.nearestMark.reel, 20);
  }
  void route;
  return o;
}

/** The exact arguments report_location expects, so a small model can copy instead of compute. */
export function reportArgs(route: PlantRoute, r: LocateResult): Record<string, unknown> {
  const w = r.where;
  const o: Record<string, unknown> = {
    route_id: route.id,
    span_from: w.spanFrom,
    span_to: w.spanTo ?? w.spanFrom,
    offset_ft: round(w.offsetFt, 0) ?? 0,
  };
  const structure = w.structure ?? (w.kind === 'inside-plant' ? route.structures[0]?.id : undefined);
  if (structure) o.structure = structure;
  return o;
}

export function compactLocate(o: LocateOutcome | LocateFaultOutcome): { summary: string; data: Record<string, unknown> } {
  const r = o.result;
  const t = o.stored.trace;
  const data: Record<string, unknown> = {
    route_id: o.route.id,
    route_name: cleanText(o.route.name, 80),
    answer: answerOf(o.route, r),
  };
  if (o.event) data.event = compactEvent(o.event);
  data.inputs = {
    display_m: round(o.displayM, 1),
    ior_in_file: round(o.input.iorUsed, 5),
    wavelength_nm: o.input.lambdaNm,
    launch_m: round(o.input.launchM ?? 0, 1),
    direction: o.input.direction,
    direction_why: cleanText(o.directionWhy, 120),
  };
  if (r.calibration) {
    data.calibration = {
      used: r.calibration.used,
      helix_factor_pct: round(r.calibration.helixFactorPct, 3),
      matched: r.calibration.matched?.length ?? 0,
      note: cleanText(r.calibration.note, 160),
    };
  }
  data.math = mathLines(r);
  if (o.labeled) data.marked_by_hand = cleanText(o.labeled, 400);
  const fo = o as LocateFaultOutcome;
  if (fo.fault) {
    data.why_this_event = cleanText(fo.fault.why, 200);
    if (fo.alternatives?.length) {
      data.alternatives = fo.alternatives.map((a) => {
        const x: Record<string, unknown> = { event_id: a.event.id, type: a.event.type, x_m: round(a.event.xM, 1), why: cleanText(a.why, 100) };
        if (a.result) {
          x.span_from = a.result.where.spanFrom;
          x.span_to = a.result.where.spanTo;
          x.offset_ft = round(a.result.where.offsetFt, 0);
          if (a.result.where.structure) x.structure = a.result.where.structure;
        }
        return x;
      });
    }
    data.route_match = {
      how: fo.routeChoice.how,
      why: fo.routeChoice.why,
      ...(fo.routeChoice.candidates.length > 1
        ? { other_candidates: fo.routeChoice.candidates.slice(1, 4).map((c) => ({ route_id: c.id, score: round(c.matchScore ?? null, 3) })) }
        : {}),
    };
    data.confidence = fo.confidence;
  }
  const warnings = cleanList([...(fo.warnings ?? r.warnings ?? []), ...(o.notes ?? [])], 8, 360);
  if (warnings.length) data.warnings = warnings;
  data.report_location_args = reportArgs(o.route, r);

  const u = Math.max(r.uncertaintyFt?.minus ?? 0, r.uncertaintyFt?.plus ?? 0);
  const mark = r.nearestMark?.expectedMarkAtFault;
  const ev = o.event ? `${o.event.type} event ${o.event.id} at ${round(o.event.xM, 1)} m` : `${round(o.displayM, 1)} m`;
  const summary = [
    cleanText(r.summary, 240),
    `From ${ev} on the trace (${t.meta.wavelengthNm} nm, IOR ${round(o.input.iorUsed, 4)} in the file, launch ${round(o.input.launchM ?? 0, 0)} m).`,
    `Uncertainty about +/-${round(u, 0)} ft` + (r.searchWindow ? `; search ${r.searchWindow.fromStructure} to ${r.searchWindow.toStructure}.` : '.'),
    mark !== null && mark !== undefined ? `Expected jacket mark at the fault about ${mark}.` : '',
    warnings.length ? `${warnings.length} warning(s).` : '',
    'Next: call report_location with report_location_args.',
  ]
    .filter(Boolean)
    .join(' ');
  return { summary, data };
}
