/**
 * The analysis of a stored trace, kept in this process's memory (the backbone plan, section A). The database keeps no
 * analysis: it depends only on the file's bytes and the launch length, so every instance can work it out again, and a
 * cache keyed by organization, SHA-256 and launch is the same on every replica. What a person said about a trace (labels,
 * hand-added events, the expected length) is read from the database on every call and never cached here.
 *
 * Every value is frozen when it comes in (the analysis' plain objects; the bytes and samples are typed arrays, read-only by
 * rule, as in the memory store), so every reader can share it. Least recently used goes first past the byte budget. Two
 * readers that miss on the same key at once wait for one analysis, not two.
 */
import type { AnalyzedTrace, SorFile } from '../contract.js';
import { deepFreeze, type Analysis } from '../store.js';

export interface CachedAnalysis {
  /** Frozen; its id and sha256 are the stored trace's. Its fileName is the first uploader's: a reader sets its own row's. */
  readonly trace: AnalyzedTrace;
  readonly sor: SorFile;
  /** The file's bytes (shared, read-only by rule). */
  readonly bytes: Uint8Array;
}

export function cacheKey(orgId: string, sha256: string, launchM: number | undefined): string {
  return `${orgId}|${sha256}|${launchM === undefined ? '' : String(launchM)}`;
}

/** An analysis as the cache keeps it: a copy of the trace with this id and sha256, frozen with the sor; a copy of the bytes. */
export function adopt(analysis: Analysis, sha256: string, bytes: Uint8Array): CachedAnalysis {
  const trace: AnalyzedTrace = { ...analysis.trace, id: sha256.slice(0, 16), sha256 };
  deepFreeze(trace);
  deepFreeze(analysis.sor);
  return Object.freeze({ trace, sor: analysis.sor, bytes: new Uint8Array(bytes) });
}

function sizeOf(a: CachedAnalysis): number {
  return a.bytes.byteLength + (a.sor?.data?.samplesDb?.byteLength ?? 0) + 4096;
}

export class AnalysisCache {
  private readonly map = new Map<string, CachedAnalysis>(); // insertion order = least recently used first
  private readonly loading = new Map<string, Promise<CachedAnalysis | null>>();
  private used = 0;

  constructor(private readonly maxBytes: number) {
    if (!(maxBytes > 0)) throw new Error('analysis cache: the byte budget must be positive');
  }

  get(key: string): CachedAnalysis | undefined {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, v: CachedAnalysis): void {
    const old = this.map.get(key);
    if (old) {
      this.used -= sizeOf(old);
      this.map.delete(key);
    }
    this.map.set(key, v);
    this.used += sizeOf(v);
    // The newest one stays even alone over the budget: the caller is about to use it.
    for (const [k, e] of this.map) {
      if (this.used <= this.maxBytes || k === key) break;
      this.map.delete(k);
      this.used -= sizeOf(e);
    }
  }

  /** The cached value, or the one `load` makes (one load per key at a time; a failed load is not kept). */
  async through(key: string, load: () => Promise<CachedAnalysis | null>): Promise<CachedAnalysis | null> {
    const hit = this.get(key);
    if (hit) return hit;
    const running = this.loading.get(key);
    if (running) return running;
    // load starts on the next microtask, after the promise is registered, so its end always finds and removes it.
    const p = Promise.resolve()
      .then(load)
      .then((v) => {
        if (v) this.set(key, v);
        return v;
      })
      .finally(() => this.loading.delete(key));
    this.loading.set(key, p);
    return p;
  }

  /** Forget every launch of these bytes in this organization (their last trace was deleted). */
  dropBytes(orgId: string, sha256: string): void {
    const prefix = `${orgId}|${sha256}|`;
    for (const [k, e] of [...this.map]) {
      if (!k.startsWith(prefix)) continue;
      this.map.delete(k);
      this.used -= sizeOf(e);
    }
  }

  clear(): void {
    this.map.clear();
    this.used = 0;
  }

  stats(): { entries: number; bytes: number } {
    return { entries: this.map.size, bytes: this.used };
  }
}
