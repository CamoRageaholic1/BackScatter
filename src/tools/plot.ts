/**
 * The trace pictures for a stored trace (the labeled view: hand-added events included), with the
 * deterministic fault drawn as the heavy line. Deterministic: no model call. Used by GET
 * /v1/traces/:id/plot.png, `bsx plot`, the MCP trace_plot tool and the AI second opinion.
 */
import { createHash } from 'node:crypto';
import type { SorFile } from '../contract.js';
import type { StoredTrace } from '../store.js';
import { renderEnds, renderEndsAsync, renderOverview, renderOverviewAsync, type PlotImage, type PlotInput } from '../report/trace-png.js';
import { findFault } from './finding.js';
import { getStored, ServiceError } from './service.js';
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
export async function deterministicFaultId(ctx: ServiceCtx, traceId: string, expectedLengthM?: number, stored?: StoredTrace): Promise<string | null> {
  try {
    const f = await findFault(ctx, { traceId, expectedLengthM, ...(stored ? { stored } : {}) });
    return f.outcome === 'no_event' ? null : f.fault.event.id;
  } catch (e) {
    // a refusal to come back later (busy, rate limited) fails the picture: drawn without its fault line it would mislead
    if (e instanceof ServiceError && (e.status === 429 || e.status === 503)) throw e;
    return null;
  }
}

export function renderPlot(input: PlotInput, view: PlotView): PlotImage {
  return view === 'ends' ? renderEnds(input) : renderOverview(input);
}

// ── the picture cache ──
// Drawing and compressing a picture is the costliest thing a read-scope key can ask for, so a rendered
// picture is kept in a small bounded LRU (per process, like the store) and a second request for the same
// picture costs a hash. The key holds the trace id and its file hash, the view, the labels and hand-added
// events, and everything the renderer is given apart from the samples (events, fault, end), so a label or
// a hand-added event that changes the picture is a different key and the old entry just ages out. A
// concurrent request for the same picture waits on the first render instead of starting another.
export const PLOT_CACHE_MAX = 32;
const plotCache = new Map<string, Promise<PlotImage>>();
const plotCacheStats = { hits: 0, misses: 0 };

/** Cache counters and size (for tests and diagnostics). */
export function plotCacheInfo(): { size: number; hits: number; misses: number } {
  return { size: plotCache.size, ...plotCacheStats };
}

export function clearPlotCache(): void {
  plotCache.clear();
  plotCacheStats.hits = 0;
  plotCacheStats.misses = 0;
}

function plotKey(s: StoredTrace, input: PlotInput, view: PlotView): string {
  const { samplesDb: _samples, ...rest } = input; // the samples are covered by the file's sha256
  const h = createHash('sha256');
  h.update(JSON.stringify([s.id, s.sha256, view, s.launchM ?? null, s.labels ?? null, s.added ?? null, rest]));
  return h.digest('hex');
}

/** One picture, from the cache when the same one was drawn before; the PNG compression runs off the event loop. */
export function renderPlotCached(s: StoredTrace, input: PlotInput, view: PlotView): Promise<PlotImage> {
  const key = plotKey(s, input, view);
  const hit = plotCache.get(key);
  if (hit) {
    plotCacheStats.hits++;
    plotCache.delete(key); // most recently used goes last
    plotCache.set(key, hit);
    return hit;
  }
  plotCacheStats.misses++;
  const p = (view === 'ends' ? renderEndsAsync(input) : renderOverviewAsync(input)).catch((err) => {
    if (plotCache.get(key) === p) plotCache.delete(key);
    throw err;
  });
  plotCache.set(key, p);
  while (plotCache.size > PLOT_CACHE_MAX) plotCache.delete(plotCache.keys().next().value as string);
  return p;
}

/** One picture of a stored trace the caller owns (404 for another key's trace). */
export async function tracePlot(ctx: ServiceCtx, traceId: string, view: PlotView = 'overview', expectedLengthM?: number): Promise<{ stored: StoredTrace; image: PlotImage }> {
  const stored = await getStored(ctx, traceId);
  // The fault line is drawn from the same read as the picture, never from a later one.
  const faultId = await deterministicFaultId(ctx, traceId, expectedLengthM, stored);
  return { stored, image: await renderPlotCached(stored, plotInputOf(stored, faultId), view) };
}
