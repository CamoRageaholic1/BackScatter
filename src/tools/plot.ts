/**
 * The trace pictures for a stored trace (the labeled view: hand-added events included), with the
 * deterministic fault drawn as the heavy line. Deterministic: no model call. Used by GET
 * /v1/traces/:id/plot.png, `bsx plot`, the MCP trace_plot tool and the AI second opinion.
 */
import type { SorFile } from '../contract.js';
import type { StoredTrace } from '../store.js';
import { renderEnds, renderOverview, type PlotImage, type PlotInput } from '../report/trace-png.js';
import { findFault } from './finding.js';
import { getStored } from './service.js';
import type { ServiceCtx } from './types.js';

export type PlotView = 'overview' | 'ends';
export const PLOT_VIEWS: readonly PlotView[] = ['overview', 'ends'];

/** What the renderer needs from a stored trace (its events as the labeled view has them). */
export function plotInputOf(s: StoredTrace, faultId: string | null): PlotInput {
  const d = s.sor.data as SorFile['data'] & { offsetM?: number };
  return {
    samplesDb: d.samplesDb,
    spacingM: d.spacingM,
    offsetM: d.offsetM ?? 0,
    wavelengthNm: s.trace.meta.wavelengthNm,
    events: (s.trace.events ?? []).map((e) => ({ id: e.id, xM: e.xM, source: e.source, type: e.type })),
    faultId,
    endM: s.trace.endM,
  };
}

/** The deterministic fault event id (find_fault, at the expected length when given), or null when there is none. */
export async function deterministicFaultId(ctx: ServiceCtx, traceId: string, expectedLengthM?: number): Promise<string | null> {
  try {
    return (await findFault(ctx, { traceId, expectedLengthM })).fault.event.id;
  } catch {
    return null;
  }
}

export function renderPlot(input: PlotInput, view: PlotView): PlotImage {
  return view === 'ends' ? renderEnds(input) : renderOverview(input);
}

/** One picture of a stored trace the caller owns (404 for another key's trace). */
export async function tracePlot(ctx: ServiceCtx, traceId: string, view: PlotView = 'overview', expectedLengthM?: number): Promise<{ stored: StoredTrace; image: PlotImage }> {
  const stored = getStored(ctx, traceId);
  const faultId = await deterministicFaultId(ctx, traceId, expectedLengthM);
  return { stored, image: renderPlot(plotInputOf(stored, faultId), view) };
}
