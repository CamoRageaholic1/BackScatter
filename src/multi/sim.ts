/**
 * Synthetic shots with known truth for the multi-trace functions: a Backscatter engine link is
 * simulated, written as a .sor file, parsed and analyzed, exactly as an uploaded file would be.
 * All plant is fictional. Used by test/multi-*.test.ts and handy for demos and eval cases.
 */
import type { AnalyzedTrace, SorFile } from '../contract.js';
import { BSEngine } from '../engine.js';
import { parseSor } from '../sor/parse.js';
import { analyzeTrace, traceToSor } from '../trace/analyze.js';
import { applyLabels, type Labels } from '../trace/labels.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface SimSettings { lambda: number; pulseNs?: number; rangeM?: number; avgSec?: number; seed?: number; ior?: number }

export interface SimShot {
  /** the engine's truth for the link as shot (event kind, x, loss, apparent one-way loss) */
  truth: Array<{ kind: string; x: number; loss: number | null; apparent?: number }>;
  bytes: Uint8Array;
  sor: SorFile;
  trace: AnalyzedTrace;
}

/** Simulate one shot of `link` and read it back like an upload. `general` goes into GenParams. */
export function simShot(link: any, settings: SimSettings, general: Record<string, string> = {}, labels?: Labels): SimShot {
  const st = { pulseNs: 100, rangeM: 20000, avgSec: 30, seed: 1, ...settings };
  const res = BSEngine.simulate(link, st);
  res.timestamp = 1700000000;
  const bytes = traceToSor(res, undefined, { cableId: 'NF-TEST', fiberId: '1', locationA: 'Test hut', locationB: 'Test cabinet', ...general });
  const sor = parseSor(bytes);
  let trace: AnalyzedTrace = analyzeTrace(sor, { fileName: 'sim.sor', sha256: hexOf(bytes) });
  if (labels) trace = applyLabels(trace, labels);
  return { truth: (res.truth?.events ?? []).map((e: any) => ({ kind: e.kind, x: e.x, loss: e.loss ?? null, apparent: e.apparent })), bytes, sor, trace };
}

/** The same link shot from the far end (the engine reverses the element list). */
export function reverseLink(link: any): any {
  return BSEngine.reverseLink(link);
}

/** A deterministic 16-hex id for a simulated file (not a real hash; tests only need it stable). */
function hexOf(b: Uint8Array): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < b.length; i++) {
    h1 = Math.imul(h1 ^ b[i], 16777619) >>> 0;
    h2 = Math.imul(h2 ^ b[i], 2246822519) >>> 0;
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).repeat(4);
}
