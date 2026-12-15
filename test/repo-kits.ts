/**
 * The trace store drivers as the shared test suites (test/suites/) see them: how to open an empty store, and a second way
 * in to the same traces for a test that changes something "from the side" while a request runs (what used to be a direct
 * TraceStore call). The memory kit's side door is the TraceStore itself, whose calls take effect at once; the database
 * kit's (test/pg-kit.ts) is a second PgTraceRepo on the same database, another instance of the service with its own
 * analysis cache. Every side-door call returns a promise; a test awaits it, or hands it to `afterGet` as a barrier, so it
 * has landed before the next read either way.
 */
import type { Principal } from '../src/principal.js';
import { TraceStore, type AnalyzeFn, type ManualEventRecord, type PutOptions, type StoredTrace } from '../src/store.js';
import type { Labels } from '../src/trace/labels.js';
import { MemoryTraceRepo, type TraceRepo } from '../src/trace-repo.js';
import type { Deps } from '../src/tools/types.js';

export interface KitOptions {
  analyze: AnalyzeFn;
  /** The worker pool, for a driver that analyzes on a cache miss (the database driver). */
  analyzeAsync?: Deps['analyzeAsync'];
  ttlMs?: number;
  now?: () => number;
}

export interface SideDoor {
  setLabels(p: Principal, id: string, labels: Labels): Promise<void>;
  setManual(p: Principal, id: string, added: ManualEventRecord[], labels?: Labels): Promise<void>;
  setExpected(p: Principal, id: string, m: number | null): Promise<void>;
  delete(p: Principal, id: string): Promise<void>;
  put(p: Principal, bytes: Uint8Array, name: string, opts?: PutOptions): Promise<void>;
}

export interface KitRepo<R extends TraceRepo = TraceRepo> {
  repo: R;
  side: SideDoor;
  close(): Promise<void>;
}

export interface RepoKit {
  name: 'memory' | 'database';
  open(o: KitOptions): Promise<KitRepo>;
}

export const memoryKit: RepoKit = {
  name: 'memory',
  async open(o) {
    const store = new TraceStore({ ttlMs: o.ttlMs ?? 3600_000, maxEntries: 100, maxBytes: 1 << 28, analyze: o.analyze, sweepIntervalMs: 0, ...(o.now ? { now: o.now } : {}) });
    // async functions run to their first await at once: each store call below happens when it is called, as before.
    const side: SideDoor = {
      async setLabels(p, id, labels) {
        store.setLabels(p.ownerKey, id, labels);
      },
      async setManual(p, id, added, labels) {
        store.setManual(p.ownerKey, id, added, labels);
      },
      async setExpected(p, id, m) {
        store.setExpected(p.ownerKey, id, m);
      },
      async delete(p, id) {
        store.delete(p.ownerKey, id);
      },
      async put(p, bytes, name, opts) {
        store.put(p.ownerKey, bytes, name, opts);
      },
    };
    return { repo: new MemoryTraceRepo(store), side, close: async () => store.close() };
  },
};

export const REPO_METHODS = ['reuse', 'put', 'putAnalyzed', 'get', 'mutate', 'setExpected', 'recordGrade', 'listRows', 'delete', 'heldBy', 'stats'] as const;

/** Every method of this repo atomic as before, after 0 to 3 turns of the event loop (a round trip), from `rnd`. */
export function jittered<R extends TraceRepo>(repo: R, rnd: () => number): R {
  const turn = () => new Promise<void>((r) => setImmediate(r));
  for (const m of REPO_METHODS) {
    const orig = (repo as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[m].bind(repo);
    (repo as unknown as Record<string, unknown>)[m] = async (...a: unknown[]) => {
      for (let k = Math.floor(rnd() * 4); k > 0; k--) await turn();
      return orig(...a);
    };
  }
  return repo;
}

export interface GetHooks {
  /** How many gets have returned. */
  gets: number;
  /** Runs once the n-th get has read (before that get returns to its caller). */
  hook: ((n: number, id: string) => void | Promise<void>) | null;
  /** Awaited before every get reads: a change started elsewhere lands before the next read. */
  barrier: Promise<unknown> | null;
}

/** This repo with a hook after each get, and a barrier before it. */
export function afterGet<R extends TraceRepo>(repo: R): R & GetHooks {
  const h = repo as R & GetHooks;
  h.gets = 0;
  h.hook = null;
  h.barrier = null;
  const orig = repo.get.bind(repo);
  h.get = async (p: Principal, id: string): Promise<StoredTrace | null> => {
    if (h.barrier) await h.barrier;
    const r = await orig(p, id);
    h.gets++;
    await h.hook?.(h.gets, id);
    return r;
  };
  return h;
}
