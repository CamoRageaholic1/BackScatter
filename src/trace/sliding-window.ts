/**
 * The k-th smallest sample of a window that moves over a trace a few samples at a time: the very sample a sort of the window
 * would give, without a sort for every place. The samples of a block twice as wide as the window are ranked once, and those
 * inside the window are counted by rank (a Fenwick tree). No sums of samples, so nothing is rounded. A window that does not
 * overlap the last ones by much is sorted on its own: that is the faster way there.
 */
export interface SlidingWindow {
  /** the k-th smallest (from 0) of samples a to b */
  kth(a: number, b: number, k: number): number;
  /** the k-th smallest distance from `from` among samples a to b, `from` being their (b - a >> 1)-th smallest */
  kthDistance(a: number, b: number, k: number, from: number): number;
}

/** How many close windows in a row are sorted before the block is ranked: most searches end there. */
const SORTED_FIRST = 4;

export function slidingWindow(y: ArrayLike<number>, n = y.length): SlidingWindow {
  let near = 0, lastA = NaN, lastB = NaN;
  // the last window sorted on its own
  let own: Float64Array | null = null, ownA = NaN, ownB = NaN;
  // the block, from sample lo: its samples in order, each sample's rank in it, the counts by rank, and the window counted
  let lo = 0, hi = 0, v = new Float64Array(0), rank = new Int32Array(0), tree = new Int32Array(0), top = 1, inA = 0, inB = 0;

  const count = (i: number, d: number) => { for (let j = rank[i - lo] + 1; j < tree.length; j += j & -j) tree[j] += d; };
  const nth = (k: number): number => {
    let j = 0, left = k + 1;
    for (let s = top; s > 0; s >>= 1) if (j + s < tree.length && tree[j + s] < left) { j += s; left -= tree[j]; }
    return v[j];
  };
  const rankBlock = (a: number, b: number): boolean => {
    const more = b - a, up = !(a < lastA);
    lo = up ? a : Math.max(0, a - more); hi = up ? Math.min(n, b + more) : b;
    v = Float64Array.from({ length: hi - lo }, (_, j) => y[lo + j]).sort();
    inA = inB = a;
    if (Number.isNaN(v[v.length - 1])) { hi = lo; return false; }
    rank = new Int32Array(v.length);
    for (let j = 0; j < v.length; j++) {
      const x = y[lo + j];
      let p = 0, q = v.length;
      while (p < q) { const m = (p + q) >> 1; if (v[m] < x) p = m + 1; else q = m; }
      rank[j] = p;
    }
    tree = new Int32Array(v.length + 1);
    for (top = 1; 2 * top < tree.length;) top *= 2;
    return true;
  };
  /** The ranked block moved to samples a to b, or null: that window is sorted on its own. */
  const move = (a: number, b: number): ((k: number) => number) | null => {
    if (a === ownA && b === ownB) return null;
    if (a !== lastA || b !== lastB) near = Math.abs(a - lastA) + Math.abs(b - lastB) <= Math.max(2, (b - a) >> 4) ? near + 1 : 0;
    let ok = near >= SORTED_FIRST;
    if (ok && !(a >= lo && b <= hi && a < inB && b > inA)) ok = rankBlock(a, b);
    lastA = a; lastB = b;
    if (!ok) return null;
    while (inB < b) count(inB++, 1);
    while (inA > a) count(--inA, 1);
    while (inB > b) count(--inB, -1);
    while (inA < a) count(inA++, -1);
    return nth;
  };
  const at = (a: number, b: number): ((k: number) => number) => {
    const ranked = move(a, b);
    if (ranked) return ranked;
    if (a !== ownA || b !== ownB || !own) { own = Float64Array.from({ length: b - a }, (_, j) => y[a + j]).sort(); ownA = a; ownB = b; }
    const o = own;
    return (k) => o[k];
  };
  return {
    kth: (a, b, k) => at(a, b)(k),
    kthDistance: (a, b, k, from) => {
      // (below the middle one the distances grow downwards, from it on upwards: the k + 1 least are some of each)
      const of = at(a, b), m = b - a, h = m >> 1, need = k + 1;
      const under = (x: number) => Math.abs(of(h - 1 - x) - from), over = (x: number) => Math.abs(of(h + x) - from);
      let p = Math.max(0, need - (m - h)), q = Math.min(h, need);
      while (p < q) { const x = (p + q) >> 1; if (under(x) < over(need - x - 1)) p = x + 1; else q = x; }
      return Math.max(p > 0 ? under(p - 1) : -Infinity, need - p > 0 ? over(need - p - 1) : -Infinity);
    },
  };
}
