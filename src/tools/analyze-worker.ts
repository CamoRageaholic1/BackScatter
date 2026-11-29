/**
 * Worker thread: parse + analyze one .sor file, or work out one cable batch. Runs off the main thread so a crafted file or
 * a large batch cannot freeze the service; the pool (analyze-pool.ts) enforces the time and memory limits and sends one
 * job at a time.
 *
 * Conversations (every message carries the job id):
 *   file:   pool -> { bytes, fileName, sha256, launchM }        worker -> { ok, sor, trace } or { ok: false, stage, message }
 *   cable:  pool -> { op: 'cable', count, args, units }
 *           worker -> { need: i }  pool -> { entry }             once per entry, in order (each copy is one fiber's)
 *           worker -> { ok: true, out } or { ok: false, message }
 */
import { parentPort } from 'node:worker_threads';
import { parseSor } from '../sor/parse.js';
import { analyzeTrace } from '../trace/analyze.js';
import { isUnits, withUnits } from '../units.js';
import type { CableEntry, CableWorkArgs } from './workbench.js';

interface FileJob {
  id: number;
  op?: undefined;
  bytes: Uint8Array;
  fileName: string;
  sha256: string;
  launchM?: number;
}

interface CableJob {
  id: number;
  op: 'cable';
  count: number;
  args: CableWorkArgs;
  units: string;
}

const msg = (err: unknown) => String((err as Error)?.message ?? err).slice(0, 300);

/** The cable job collecting its entries (the pool sends one job at a time). */
let cable: { job: CableJob; entries: CableEntry[] } | null = null;

function analyzeFile(job: FileJob): void {
  let sor;
  try {
    sor = parseSor(job.bytes);
  } catch (err) {
    parentPort!.postMessage({ id: job.id, ok: false, stage: 'parse', message: msg(err) });
    return;
  }
  try {
    const trace = analyzeTrace(sor, { fileName: job.fileName, sha256: job.sha256, launchM: job.launchM, keepResult: false });
    parentPort!.postMessage({ id: job.id, ok: true, sor, trace });
  } catch (err) {
    parentPort!.postMessage({ id: job.id, ok: false, stage: 'analyze', message: msg(err) });
  }
}

async function workCable(job: CableJob, entries: CableEntry[]): Promise<void> {
  try {
    // loaded on the first batch only, so a worker that only analyzes files never loads the workbench (and its reports)
    const { cableWork } = await import('./workbench.js');
    const units = isUnits(job.units) ? job.units : 'm';
    const out = await withUnits(units, () => cableWork(entries, job.args));
    parentPort!.postMessage({ id: job.id, ok: true, out });
  } catch (err) {
    parentPort!.postMessage({ id: job.id, ok: false, message: msg(err) });
  }
}

parentPort?.on('message', (m: (FileJob | CableJob | { id: number; op?: undefined; entry: CableEntry }) & Record<string, unknown>) => {
  if (m.op === 'cable') {
    const job = m as CableJob;
    if (!(Number.isInteger(job.count) && job.count >= 1)) {
      parentPort!.postMessage({ id: job.id, ok: false, message: 'a cable batch needs its entries' });
      return;
    }
    cable = { job, entries: [] };
    parentPort!.postMessage({ id: job.id, need: 0 });
    return;
  }
  if ('entry' in m) {
    if (!cable || cable.job.id !== m.id) {
      parentPort!.postMessage({ id: m.id, ok: false, message: 'unexpected message' });
      return;
    }
    cable.entries.push(m.entry as CableEntry);
    if (cable.entries.length < cable.job.count) {
      parentPort!.postMessage({ id: m.id, need: cable.entries.length });
      return;
    }
    const { job, entries } = cable;
    cable = null;
    void workCable(job, entries);
    return;
  }
  analyzeFile(m as FileJob);
});
