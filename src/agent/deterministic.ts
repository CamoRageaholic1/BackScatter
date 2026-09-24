/**
 * Deterministic /v1/ask: locate_fault plus a templated plain-language answer. Used when AI_PROVIDER=off
 * and as the fallback when a model does not finish with a valid report_location.
 */
import { answerOf, compactLocate, reportArgs } from '../tools/compact.js';
import { brief, cleanText, round } from '../tools/sanitize.js';
import type { LocateFaultOutcome } from '../tools/service.js';
import { groundOfReport, locateFault } from '../tools/service.js';
import type { ServiceCtx } from '../tools/types.js';
import type { AskLocation, AskResult } from './types.js';

const fmt = (v: number | null | undefined, d = 0) => {
  const r = round(v ?? null, d);
  return r === null ? '?' : r.toLocaleString('en-US', { maximumFractionDigits: d });
};

export function templateAnswer(o: LocateFaultOutcome): string {
  const r = o.result;
  const w = r.where;
  const route = o.route;
  const aName = cleanText(route.aEnd.name, 60);
  const unc = Math.max(r.uncertaintyFt?.minus ?? 0, r.uncertaintyFt?.plus ?? 0);
  const lines: string[] = [];
  if (w.kind === 'span') {
    lines.push(`Go to the span ${w.spanFrom} to ${w.spanTo}: the fault is about ${fmt(w.offsetFt)} ft past ${w.spanFrom} (${fmt(r.groundFt)} ft from ${aName} along the route, +/-${fmt(unc)} ft).`);
  } else if (w.kind === 'structure') {
    const at = w.structure ?? w.spanFrom;
    lines.push(`The fault is at ${at}${w.inStorageAt ? ` (in the stored cable at ${w.inStorageAt})` : ''}, ${fmt(r.groundFt)} ft from ${aName} along the route (+/-${fmt(unc)} ft).`);
  } else if (w.kind === 'inside-plant') {
    lines.push(`The fault is inside ${aName}, before the cable leaves the building: check the FDP port, jumpers and inside cable first.`);
  } else {
    lines.push(`The event is past the far end of the as-built route (${cleanText(route.bEnd.name, 60)}). Check the route choice and the launch cable before sending a crew.`);
  }
  if (r.searchWindow) lines.push(`Search from ${r.searchWindow.fromStructure} to ${r.searchWindow.toStructure}.`);
  if (r.nearestMark && r.nearestMark.expectedMarkAtFault !== null && r.nearestMark.expectedMarkAtFault !== undefined) {
    lines.push(`Expected jacket mark at the fault: about ${fmt(r.nearestMark.expectedMarkAtFault)} (recorded mark ${fmt(r.nearestMark.mark)} at ${r.nearestMark.structureId}).`);
  }
  const ev = o.fault.event;
  lines.push(`OTDR event: ${ev.type} at ${fmt(ev.xM, 1)} m (${o.stored.trace.meta.wavelengthNm} nm, IOR ${round(o.input.iorUsed, 4)} set on the unit${(o.input.launchM ?? 0) > 0 ? `, ${fmt(o.input.launchM)} m launch removed` : ''}).`);
  if (r.calibration?.used) lines.push(`Calibrated on ${r.calibration.matched.length} known structure(s): helix factor ${round(r.calibration.helixFactorPct, 2)}%.`);
  if (o.labeled) lines.push(o.labeled);
  for (const wn of o.warnings.slice(0, 3)) lines.push('Warning: ' + wn);
  return lines.join(' ');
}

/** The same plain-language answer, built from a compact locate_fault / locate_event tool output. */
export function templateFromCompact(d: Record<string, unknown>): string {
  const a = (d.answer ?? {}) as Record<string, any>;
  const pm = (a.plus_minus_ft ?? {}) as { minus?: number; plus?: number };
  const unc = Math.max(pm.minus ?? 0, pm.plus ?? 0);
  const lines: string[] = [];
  if (a.where === 'span') {
    lines.push(`Go to the span ${a.span_from} to ${a.span_to}: the fault is about ${fmt(a.offset_ft)} ft past ${a.span_from} (${fmt(a.ground_ft_from_a)} ft from the A end along the route, +/-${fmt(unc)} ft).`);
  } else if (a.where === 'structure') {
    lines.push(`The fault is at ${a.structure ?? a.span_from}${a.in_storage_at ? ` (in the stored cable at ${a.in_storage_at})` : ''}, ${fmt(a.ground_ft_from_a)} ft from the A end along the route (+/-${fmt(unc)} ft).`);
  } else if (a.where === 'inside-plant') {
    lines.push('The fault is inside the building at the shooting end, before the cable leaves it: check the FDP port, jumpers and inside cable first.');
  } else {
    lines.push('The event is past the far end of the as-built route. Check the route choice and the launch cable before sending a crew.');
  }
  const search = a.search as { from?: string; to?: string } | undefined;
  if (search?.from) lines.push(`Search from ${search.from} to ${search.to}.`);
  const jm = a.jacket_mark as { expected_mark_at_fault?: number | null; mark_there?: number; near_structure?: string } | undefined;
  if (jm && jm.expected_mark_at_fault !== null && jm.expected_mark_at_fault !== undefined) {
    lines.push(`Expected jacket mark at the fault: about ${fmt(jm.expected_mark_at_fault)} (recorded mark ${fmt(jm.mark_there)} at ${jm.near_structure}).`);
  }
  const ev = d.event as { type?: string; x_m?: number } | undefined;
  const inp = (d.inputs ?? {}) as { wavelength_nm?: number; ior_in_file?: number; launch_m?: number };
  if (ev) lines.push(`OTDR event: ${ev.type} at ${fmt(ev.x_m, 1)} m (${inp.wavelength_nm} nm, IOR ${inp.ior_in_file} set on the unit${(inp.launch_m ?? 0) > 0 ? `, ${fmt(inp.launch_m)} m launch removed` : ''}).`);
  if (typeof d.marked_by_hand === 'string') lines.push(cleanText(d.marked_by_hand, 400));
  for (const w of ((d.warnings as string[] | undefined) ?? []).slice(0, 3)) lines.push('Warning: ' + cleanText(w, 400));
  return lines.join(' ');
}

export function locationFromOutcome(o: LocateFaultOutcome, explanation: string): AskLocation {
  const args = reportArgs(o.route, o.result) as { route_id: string; span_from: string; span_to: string; offset_ft: number; structure?: string };
  return {
    route_id: args.route_id,
    span_from: args.span_from,
    span_to: args.span_to,
    offset_ft: args.offset_ft,
    ...(args.structure ? { structure: args.structure } : {}),
    ground_ft: round(groundOfReport(o.route, args), 0),
    confidence: o.confidence,
    explanation,
    source: 'deterministic',
  };
}

export async function deterministicAsk(ctx: ServiceCtx, a: { traceId: string; routeId?: string }): Promise<AskResult> {
  const t0 = Date.now();
  const o = await locateFault(ctx, a);
  const ms = Date.now() - t0;
  const c = compactLocate(o);
  const answer = templateAnswer(o);
  return {
    answer,
    location: locationFromOutcome(o, answer),
    locate: { ...answerOf(o.route, o.result), route_id: o.route.id, report_location_args: reportArgs(o.route, o.result) },
    toolTrace: [{ step: 1, tool: 'locate_fault', args: brief({ trace_id: a.traceId, ...(a.routeId ? { route_id: a.routeId } : {}) }), ok: true, ms, summary: brief(c.summary, 400) }],
    model: null,
    api: null,
    usage: null,
    deterministic: true,
    fallback: false,
    steps: 1,
    invalidToolCalls: 0,
    rejectedReports: 0,
    latencyMs: Date.now() - t0,
    warnings: o.warnings,
    traceId: a.traceId,
    routeId: o.route.id,
  };
}
