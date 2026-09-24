/**
 * The part of a FiberReportInput that comes straight from an analysis (src/contract.ts AnalyzedTrace,
 * with labels applied: src/trace/labels.ts applyLabels / service viewOf) and its parsed file. Grading
 * (checks, verdict, span), the located fault, job details and notes come from the other modules and
 * are added by the caller.
 */
import type { AnalyzedTrace, SorFile } from '../contract.js';
import type { FiberReportInput, ReportEvent } from './types.js';

export function reportEventsFromTrace(t: Pick<AnalyzedTrace, 'events'>): ReportEvent[] {
  return (t.events ?? []).map((e) => ({
    id: e.id,
    xM: e.xM,
    type: e.type,
    role: e.role ?? null,
    lossDb: e.lossDb,
    reflDb: e.reflDb,
    attBeforeDbPerKm: e.attBeforeDbPerKm,
    source: e.source,
    flags: e.saturated && !e.flags.includes('saturated') ? [...e.flags, 'saturated'] : e.flags,
  }));
}

export function fiberInputFromTrace(t: Pick<AnalyzedTrace, 'fileName' | 'meta' | 'events'>, sor: Pick<SorFile, 'data'>): Pick<FiberReportInput, 'file' | 'trace' | 'events'> {
  const m = t.meta;
  const d = sor.data as SorFile['data'] & { offsetM?: number };
  return {
    file: {
      name: t.fileName, cableId: m.cableId, fiberId: m.fiberId, locationA: m.locationA, locationB: m.locationB,
      wavelengthNm: m.wavelengthNm, pulseNs: m.pulseNs, ior: m.ior, rangeM: m.rangeM, dateIso: m.dateIso,
    },
    trace: { spacingM: d.spacingM, offsetM: d.offsetM ?? 0, samplesDb: d.samplesDb },
    events: reportEventsFromTrace(t),
  };
}
