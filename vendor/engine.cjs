/* BACKSCATTER OTDR physics + analysis engine.
 * Defines globalThis.BSEngine. Plain ES2020, no DOM, no imports.
 *
 * Signal chain (all linear power relative to peak launched pulse power P0):
 *   1. Walk the link tree on an optical-path-length (OPL) grid. Backscatter density
 *      b(u) = 10^(bs/10)/(c/2 per ns) * T2(u) is integrated exactly per cell; reflections
 *      and ghosts are deltas (weight R*T2) split between neighbouring cells so their
 *      centroid is exact. Everything past the range folds (circular buffer).
 *   2. Rect pulse: S(u) = C(u) - C(u - W) using the cumulative sum with linear
 *      interpolation (fractional widths, undersampling gives W/dx peak reduction).
 *   3. Laser/driver shape: Gaussian broadening (3 fractional box passes).
 *   4. Receiver: 3 cascaded causal moving-average stages (sinc^3 digital filter), each of
 *      width b = sqrt((k tau_p)^2 + b0^2): finite rise, compact roll-off (about W + 3b).
 *   5. Saturation at L_SAT (-25 dB 10log); overdrive feeds a peak-hold recovery tail.
 *   6. Additive Gaussian noise (linear), Brownian running sum for progressive averaging.
 *   Display D = 5 log10(L).
 */
'use strict';
(function (root) {
  // ------------------------------------------------------------------ constants
  const C_NS = 0.299792458;          // m per ns in vacuum
  const W1 = C_NS / 2;               // OPL metres of pulse per ns (c*tau/2)
  const LN10 = Math.LN10;
  const L_SAT = Math.pow(10, -2.5);  // receiver clip, -25 dB (10log) re P0
  const SAT_DB = 5 * Math.log10(L_SAT);

  // Receiver model (tuned to the SPEC dead-zone table, see test/engine.test.js)
  const RX = {
    sigGaussNs: 2.4,   // laser/driver pulse broadening (Gaussian sigma, ns)
    kBox: 0.42,        // receiver moving-average stage width as a fraction of the pulse
    box0Ns: 7.5,       // stage width floor (ns)
    nBox: 3,           // cascaded stages (sinc^3: compact, Bessel-like roll-off)
    kRec: 0.46,        // saturation recovery tail time constant, fraction of pulse
    rec0Ns: 15,        // recovery tail floor (ns)
    kTail: 0.10,       // tail amplitude as a fraction of the overdrive
    liveFrac: 0.25,    // live-fibre DC level relative to L_SAT
    liveNoise: 0.35    // live-fibre noise, fraction of the DC level
  };

  const WAVELENGTHS = [1310, 1550, 1625, 1650];
  const PULSES_NS = [5, 10, 30, 50, 100, 275, 500, 1000, 2500, 5000, 10000, 20000];
  const RANGES_M = [500, 1000, 2000, 5000, 10000, 20000, 40000, 80000, 120000, 160000];
  const AVG_SEC = [5, 10, 15, 30, 60, 90, 180];
  const DR_1310 = [12, 14.5, 18.5, 20.5, 23.5, 27.5, 29.5, 31.5, 34.5, 36, 37.5, 39];
  const DR_OFFSET = { 1310: 0, 1550: -1.5, 1625: -2.5, 1650: -3 };

  const FIBER_TYPES = {
    G652D: { label: 'G.652.D (SMF-28e+ class)',
      att: { 1310: 0.33, 1550: 0.19, 1625: 0.21, 1650: 0.24 },
      bs: { 1310: -79.4, 1550: -81.7, 1625: -82.2, 1650: -82.5 },
      n: { 1310: 1.4676, 1550: 1.4682, 1625: 1.4686, 1650: 1.4688 } },
    G657A1: { label: 'G.657.A1 (bend-insensitive)',
      att: { 1310: 0.34, 1550: 0.20, 1625: 0.22, 1650: 0.25 },
      bs: { 1310: -78.9, 1550: -81.1, 1625: -81.6, 1650: -81.9 },
      n: { 1310: 1.4674, 1550: 1.4679, 1625: 1.4683, 1650: 1.4685 } },
    G655: { label: 'G.655 (NZDSF)',
      att: { 1310: 0.36, 1550: 0.21, 1625: 0.23, 1650: 0.26 },
      bs: { 1310: -78.4, 1550: -80.6, 1625: -81.1, 1650: -81.4 },
      n: { 1310: 1.4700, 1550: 1.4700, 1625: 1.4702, 1650: 1.4703 } },
    LEGACY: { label: 'Legacy SMF (1990s, aged)',
      att: { 1310: 0.38, 1550: 0.23, 1625: 0.26, 1650: 0.30 },
      bs: { 1310: -79.6, 1550: -81.9, 1625: -82.4, 1650: -82.7 },
      n: { 1310: 1.4675, 1550: 1.4681, 1625: 1.4685, 1650: 1.4687 } }
  };
  const DEFAULT_IOR = { 1310: 1.4676, 1550: 1.4682, 1625: 1.4686, 1650: 1.4688 };
  const DEFAULT_BSC = { 1310: -79.4, 1550: -81.7, 1625: -82.2, 1650: -82.5 };
  const SPLITTER_EXCESS = { 2: 0.5, 4: 1.0, 8: 1.5, 16: 2.0, 32: 2.2, 64: 2.6 };

  // ------------------------------------------------------------------ helpers
  function atLambda(v, lambda) {
    if (v === null || v === undefined) return v;
    if (typeof v === 'number') return v;
    if (typeof v !== 'object') return Number(v);
    const keys = Object.keys(v).map(Number).filter(function (k) { return isFinite(k) && typeof v[k] === 'number'; })
      .sort(function (a, b) { return a - b; });
    if (!keys.length) return undefined;
    if (v[lambda] !== undefined && typeof v[lambda] === 'number') return v[lambda];
    if (keys.length === 1) return v[keys[0]];
    let a, b;
    if (lambda <= keys[0]) { a = keys[0]; b = keys[1]; }
    else if (lambda >= keys[keys.length - 1]) { a = keys[keys.length - 2]; b = keys[keys.length - 1]; }
    else {
      for (let i = 0; i < keys.length - 1; i++) {
        if (lambda >= keys[i] && lambda <= keys[i + 1]) { a = keys[i]; b = keys[i + 1]; break; }
      }
    }
    return v[a] + (v[b] - v[a]) * (lambda - a) / (b - a);
  }

  function mulberry32(seed) {
    let a = (seed >>> 0) || 0x9E3779B9;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Fill `out` (length len, starting at offset 0) with N(0, scale^2) added to it.
  // Marsaglia polar form of Box-Muller.
  function addGaussian(rng, out, len, scale) {
    let i = 0;
    while (i < len) {
      let u, v, s;
      do {
        u = 2 * rng() - 1; v = 2 * rng() - 1; s = u * u + v * v;
      } while (s >= 1 || s === 0);
      const f = scale * Math.sqrt(-2 * Math.log(s) / s);
      out[i++] += u * f;
      if (i < len) out[i++] += v * f;
    }
  }

  function pulseWidthM(pulseNs, ior) {
    return C_NS * pulseNs / (2 * (ior || 1.4682));
  }

  function interpLog(xs, ys, x) {
    if (x <= xs[0]) {
      const s = (ys[1] - ys[0]) / Math.log(xs[1] / xs[0]);
      return ys[0] + s * Math.log(x / xs[0]);
    }
    const nL = xs.length;
    if (x >= xs[nL - 1]) {
      const s = (ys[nL - 1] - ys[nL - 2]) / Math.log(xs[nL - 1] / xs[nL - 2]);
      return ys[nL - 1] + s * Math.log(x / xs[nL - 1]);
    }
    for (let i = 0; i < nL - 1; i++) {
      if (x >= xs[i] && x <= xs[i + 1]) {
        const f = Math.log(x / xs[i]) / Math.log(xs[i + 1] / xs[i]);
        return ys[i] + f * (ys[i + 1] - ys[i]);
      }
    }
    return ys[nL - 1];
  }

  function dynamicRange(lambda, pulseNs, avgSec) {
    const base = interpLog(PULSES_NS, DR_1310, pulseNs);
    const off = atLambda(DR_OFFSET, lambda);
    const t = avgSec > 0 ? avgSec : 180;
    return base + off + 2.5 * Math.log10(t / 180);
  }

  function splitterExcess(ratio) {
    if (SPLITTER_EXCESS[ratio] !== undefined) return SPLITTER_EXCESS[ratio];
    const obj = {};
    Object.keys(SPLITTER_EXCESS).forEach(function (k) { obj[Math.log2(Number(k))] = SPLITTER_EXCESS[k]; });
    return Math.max(0.2, atLambda(obj, Math.log2(Math.max(2, ratio))));
  }

  function fiberParams(el, lambda) {
    const ty = FIBER_TYPES[el.type] || FIBER_TYPES.G652D;
    const att = el.att !== undefined && el.att !== null ? atLambda(el.att, lambda) : atLambda(ty.att, lambda);
    const extra = el.extraAtt !== undefined && el.extraAtt !== null ? Math.max(0, atLambda(el.extraAtt, lambda)) : 0;
    const bs = el.bs !== undefined && el.bs !== null ? atLambda(el.bs, lambda) : atLambda(ty.bs, lambda);
    const n = el.n !== undefined && el.n !== null ? atLambda(el.n, lambda) : atLambda(ty.n, lambda);
    return { att: Math.max(0, att), extra: extra, bs: bs, n: n };
  }

  function lossOf(v, lambda, dflt) {
    if (v === undefined || v === null) return dflt;
    const x = atLambda(v, lambda);
    return isFinite(x) ? Math.max(0, x) : dflt;
  }
  function reflOf(v, dflt) {
    if (v === undefined) return dflt;
    return v; // null allowed (non-reflective)
  }

  function linkLength(link, lambda) {
    const lam = lambda || 1550;
    let phys = 0, opt = 0;
    const els = (link && link.elements) || [];
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el) continue;
      if (el.t === 'fiber') {
        const p = fiberParams(el, lam);
        const L = Math.max(0, el.len || 0);
        phys += L; opt += p.n * L;
      } else if (el.t === 'break' || el.t === 'end') break;
    }
    return { physicalM: phys, opticalM: opt };
  }

  function resolveSettings(s) {
    s = s || {};
    const lambda = s.lambda || 1550;
    const out = {
      lambda: lambda,
      pulseNs: s.pulseNs || 100,
      rangeM: s.rangeM || 20000,
      avgSec: s.avgSec !== undefined ? Math.max(0.25, s.avgSec) : 30,
      ior: s.ior || atLambda(DEFAULT_IOR, lambda),
      bsc: s.bsc !== undefined && s.bsc !== null ? s.bsc : atLambda(DEFAULT_BSC, lambda),
      frontRefl: s.frontRefl !== undefined ? s.frontRefl : -50,
      frontLoss: s.frontLoss !== undefined ? s.frontLoss : 0,
      seed: s.seed !== undefined ? s.seed : 12345,
      points: s.points !== undefined ? s.points : 'auto'
    };
    return out;
  }

  // Receiver constants for a given pulse, in OPL metres.
  function rxParams(pulseNs) {
    const boxNs = Math.sqrt(Math.pow(RX.kBox * pulseNs, 2) + RX.box0Ns * RX.box0Ns);
    return {
      wOpl: W1 * pulseNs,
      sigGOpl: W1 * RX.sigGaussNs,
      boxOpl: W1 * boxNs,
      tauRecOpl: W1 * (RX.kRec * pulseNs + RX.rec0Ns)
    };
  }

  // Ratio of the displayed peak of a strong unsaturated reflection to R*T2 with an
  // ideal rect pulse. Used to calibrate the reflectance computation (like a real
  // OTDR's per-pulse factory calibration). Cached per pulse.
  const _pfCache = {};
  function peakFactor(pulseNs) {
    if (_pfCache[pulseNs] !== undefined) return _pfCache[pulseNs];
    const p = rxParams(pulseNs);
    const span = p.wOpl + 8 * p.sigGOpl + (RX.nBox + 1) * p.boxOpl;
    const N = 4000;
    const h = span / N;
    const x = new Float64Array(N + 1);
    const g = new Float64Array(N + 1);
    // rect convolved with Gaussian (analytic via erf), then IIR
    const s2 = p.sigGOpl * Math.SQRT2;
    for (let i = 0; i <= N; i++) {
      const u = i * h - 4 * p.sigGOpl;
      x[i] = 0.5 * (erf(u / s2) - erf((u - p.wOpl) / s2));
    }
    // cascaded causal moving averages of width boxOpl
    const nb = Math.max(1, Math.round(p.boxOpl / h));
    let cur = x;
    for (let pass = 0; pass < RX.nBox; pass++) {
      const nx = new Float64Array(N + 1);
      let acc = 0;
      for (let i = 0; i <= N; i++) { acc += cur[i]; if (i >= nb) acc -= cur[i - nb]; nx[i] = acc / nb; }
      cur = nx;
    }
    let mx = 0;
    for (let i = 0; i <= N; i++) { g[i] = cur[i]; if (cur[i] > mx) mx = cur[i]; }
    _pfCache[pulseNs] = mx;
    return mx;
  }
  function erf(x) {
    // Abramowitz-Stegun 7.1.26 (|err| < 1.5e-7)
    const s = x < 0 ? -1 : 1; x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return s * y;
  }

  // ------------------------------------------------------------------ link walk
  function walkLink(link, st) {
    const lam = st.lambda;
    const plan = { sections: [], deltas: [], refls: [], truth: [], branchEnds: [], mainEndU: 0, maxU: 0,
      firstBs: null, mainBsSeq: [] };
    const frontR = st.frontRefl === null ? 0 : Math.pow(10, st.frontRefl / 10);
    const frontT = Math.pow(10, -(st.frontLoss || 0) / 10);
    if (frontR > 0) {
      plan.deltas.push({ u: 0, w: frontR });
      plan.refls.push({ u: 0, R: frontR, T1: 1, tSelf: frontT, key: '', main: true, label: 'front panel' });
    }
    walkPath((link && link.elements) || [], 0, frontT * frontT, '', true, plan, st, 0);
    // apparent (gainer) loss for main-path point events
    for (let i = 0; i < plan.truth.length; i++) {
      const ev = plan.truth[i];
      if (ev._bsBefore !== undefined && ev._bsAfter !== undefined && ev._bsBefore !== null && ev._bsAfter !== null) {
        ev.apparent = ev.loss + (ev._bsBefore - ev._bsAfter) / 2;
      }
      delete ev._bsBefore; delete ev._bsAfter;
    }
    return plan;
  }

  function walkPath(els, u0, T2start, key, isMain, plan, st, depth) {
    const lam = st.lambda, ior = st.ior;
    let u = u0, T2 = T2start;
    let lastBs = null;
    const pending = []; // main-path point events waiting for the next fibre's bs
    let ended = false;
    function addRefl(reflDb, tSelf, label) {
      if (reflDb === null || reflDb === undefined || !isFinite(reflDb)) return;
      const R = Math.pow(10, reflDb / 10);
      plan.deltas.push({ u: u, w: R * T2 });
      plan.refls.push({ u: u, R: R, T1: Math.sqrt(T2), tSelf: tSelf, key: key, main: isMain, label: label });
    }
    function truth(ev) {
      if (!isMain) return;
      ev.x = u / ior;
      ev._bsBefore = lastBs;
      plan.truth.push(ev);
      pending.push(ev);
    }
    for (let i = 0; i < els.length && !ended; i++) {
      const el = els[i];
      if (!el || !el.t) continue;
      switch (el.t) {
        case 'fiber': {
          const p = fiberParams(el, lam);
          const L = Math.max(0, el.len || 0);
          const opl = p.n * L;
          const kappa = 2 * (p.att + p.extra) * LN10 / 10 / 1000 / p.n; // per OPL m
          const P = Math.pow(10, p.bs / 10) / W1 * T2;
          if (opl > 0) plan.sections.push({ uA: u, uB: u + opl, P: P, kappa: kappa });
          if (isMain) {
            if (plan.firstBs === null) plan.firstBs = p.bs;
            for (let k = 0; k < pending.length; k++) pending[k]._bsAfter = p.bs;
            pending.length = 0;
            if (p.extra > 0) {
              plan.truth.push({ x: u / ior, x1: (u + opl) / ior, kind: 'extraAtt', loss: p.extra * L / 1000, refl: null, label: el.label });
            }
          }
          lastBs = p.bs;
          T2 *= Math.exp(-kappa * opl);
          u += opl;
          break;
        }
        case 'connector': case 'mech': case 'crack': case 'splice': case 'bend': {
          let loss, refl;
          if (el.t === 'connector') { loss = lossOf(el.loss, lam, 0.25); refl = reflOf(el.refl, -55); }
          else if (el.t === 'mech') { loss = lossOf(el.loss, lam, 0.2); refl = reflOf(el.refl, -45); }
          else if (el.t === 'crack') { loss = lossOf(el.loss, lam, 0.5); refl = reflOf(el.refl, -40); }
          else if (el.t === 'splice') { loss = lossOf(el.loss, lam, 0.03); refl = null; }
          else { loss = lossOf(el.loss, lam, 0); refl = null; }
          const t1 = Math.pow(10, -loss / 10);
          addRefl(refl, t1, el.label || el.t);
          truth({ kind: el.t, loss: loss, refl: (refl === undefined ? null : refl), label: el.label });
          T2 *= t1 * t1;
          break;
        }
        case 'splitter': {
          const N = Math.max(1, el.ratio || 2);
          const excess = el.excess !== undefined && el.excess !== null ? atLambda(el.excess, lam) : splitterExcess(N);
          const refl = reflOf(el.refl, null);
          const t1 = Math.pow(10, -excess / 10) / N;
          addRefl(refl, t1, el.label || 'splitter');
          truth({ kind: 'splitter', loss: 10 * Math.log10(N) + excess, refl: refl, ratio: N, label: el.label });
          const f2 = t1 * t1;
          const ob = el.otherBranches || [];
          for (let b = 0; b < ob.length; b++) {
            if (Array.isArray(ob[b])) walkPath(ob[b], u, T2 * f2, key + '/' + (b + 1), false, plan, st, depth + 1);
          }
          T2 *= f2;
          key = key + '/0';
          break;
        }
        case 'break': case 'end': {
          const refl = el.t === 'break' ? reflOf(el.refl, null) : reflOf(el.refl, -14.7);
          addRefl(refl, 1, el.label || el.t);
          truth({ kind: el.t, loss: null, refl: refl, label: el.label });
          ended = true;
          break;
        }
        default: break;
      }
    }
    if (isMain) plan.mainEndU = u; else plan.branchEnds.push(u / st.ior);
    if (u > plan.maxU) plan.maxU = u;
  }

  // ------------------------------------------------------------------ rendering
  // Circular cumulative function over cells: cell k covers [k-0.5, k+0.5) (in cell units).
  // F(q) = integral from -0.5 to q. P has length n+1.
  function cumAt(P, src, n, q) {
    let wrap = 0;
    let t = q + 0.5;
    if (t < 0 || t >= n) { wrap = Math.floor(t / n); t -= wrap * n; }
    let i = Math.floor(t);
    if (i >= n) i = n - 1;
    return P[i] + (t - i) * src[i] + wrap * P[n];
  }
  function prefix(src, n, P) {
    P[0] = 0;
    let s = 0;
    for (let i = 0; i < n; i++) { s += src[i]; P[i + 1] = s; }
    return P;
  }
  // dst[k] = (F(k + hi) - F(k + lo)) * scale ; circular.
  function boxPass(src, dst, n, lo, hi, scale, P) {
    prefix(src, n, P);
    const tot = P[n];
    // fast path: fractional offsets constant, integer parts constant
    const tl0 = lo + 0.5, th0 = hi + 0.5;
    const il = Math.floor(tl0), fl = tl0 - il;
    const ih = Math.floor(th0), fh = th0 - ih;
    for (let k = 0; k < n; k++) {
      let a = k + il, wa = 0;
      if (a < 0 || a >= n) { wa = Math.floor(a / n); a -= wa * n; }
      let b = k + ih, wb = 0;
      if (b < 0 || b >= n) { wb = Math.floor(b / n); b -= wb * n; }
      const Fa = P[a] + fl * src[a] + wa * tot;
      const Fb = P[b] + fh * src[b] + wb * tot;
      dst[k] = (Fb - Fa) * scale;
    }
  }

  function renderClean(plan, st, n, du, rxp, sigmaRef) {
    const d = new Float64Array(n);
    const period = n * du;
    const negl = sigmaRef * 1e-6; // contributions below this are invisible
    // backscatter sections
    for (let s = 0; s < plan.sections.length; s++) {
      const sec = plan.sections[s];
      addSection(d, n, du, sec.uA, sec.uB, sec.P, sec.kappa, negl * du / rxp.wOpl);
    }
    // deltas (reflections, ghosts)
    for (let i = 0; i < plan.deltas.length; i++) {
      const dl = plan.deltas[i];
      if (!(dl.w > 0)) continue;
      const q = dl.u / du;
      let k0 = Math.floor(q);
      const f = q - k0;
      let i0 = k0 % n; if (i0 < 0) i0 += n;
      let i1 = (k0 + 1) % n; if (i1 < 0) i1 += n;
      d[i0] += dl.w * (1 - f);
      d[i1] += dl.w * f;
    }
    // pulse box: S(u_k) = C(u_k) - C(u_k - W)
    const P = new Float64Array(n + 1);
    const a = new Float64Array(n);
    const wc = rxp.wOpl / du;
    boxPass(d, a, n, -wc, 0, 1, P);
    // Gaussian broadening: 3 centred box passes of width 2 sigma
    const wg = 2 * rxp.sigGOpl / du;
    let cur = a;
    if (wg > 0.25) {
      const b = d; // reuse
      boxPass(cur, b, n, -wg / 2, wg / 2, 1 / wg, P);
      boxPass(b, cur, n, -wg / 2, wg / 2, 1 / wg, P);
      boxPass(cur, b, n, -wg / 2, wg / 2, 1 / wg, P);
      cur = b;
    }
    // receiver: cascaded causal moving averages (circular like everything else)
    const bc = rxp.boxOpl / du;
    let other = cur === a ? d : a;
    if (bc > 0.25) {
      for (let pass = 0; pass < RX.nBox; pass++) {
        boxPass(cur, other, n, -bc, 0, 1 / bc, P);
        const t = cur; cur = other; other = t;
      }
    }
    const out = cur;
    let warm;
    // saturation + peak-hold recovery tail
    const er = Math.exp(-du / rxp.tauRecOpl);
    let tail = 0;
    let anySat = false;
    for (let k = 0; k < n; k++) if (out[k] > L_SAT) { anySat = true; break; }
    if (anySat) {
      warm = Math.min(n, Math.ceil(14 * rxp.tauRecOpl / du) + 2);
      for (let k = n - warm; k < n; k++) {
        const over = out[k] - L_SAT;
        tail *= er;
        if (over > 0 && RX.kTail * over > tail) tail = RX.kTail * over;
      }
      for (let k = 0; k < n; k++) {
        const s = out[k];
        const over = s - L_SAT;
        tail *= er;
        if (over > 0 && RX.kTail * over > tail) tail = RX.kTail * over;
        let v = (s > L_SAT ? L_SAT : s) + tail;
        if (v > L_SAT) v = L_SAT;
        out[k] = v;
      }
    }
    return { clean: out, anySat: anySat };
  }

  function addSection(d, n, du, uA, uB, P, kappa, neglCell) {
    if (!(uB > uA) || !(P > 0)) return;
    // cells [ (k-0.5)du, (k+0.5)du )
    let k = Math.floor(uA / du + 0.5);
    let lo = uA;
    const r = Math.exp(-kappa * du);
    const intg = function (x0, x1) { // integral of P e^{-kappa(u-uA)} over [x0,x1]
      if (kappa < 1e-15) return P * (x1 - x0);
      return P * (Math.exp(-kappa * (x0 - uA)) - Math.exp(-kappa * (x1 - uA))) / kappa;
    };
    let idx = k % n; if (idx < 0) idx += n;
    // first (partial) cell
    let hi = Math.min(uB, (k + 0.5) * du);
    d[idx] += intg(lo, hi);
    if (hi >= uB) return;
    lo = hi; k++; idx++; if (idx >= n) idx = 0;
    const kLast = Math.floor(uB / du + 0.5);
    let v = intg(lo, lo + du);
    for (; k < kLast; k++) {
      d[idx] += v;
      v *= r;
      idx++; if (idx >= n) idx = 0;
      lo += du;
      if (v < neglCell) return;
    }
    // last partial
    if (uB > lo) d[idx] += intg(lo, uB);
  }

  // ------------------------------------------------------------------ acquisition
  function inBandLive(traffic, lambda) {
    if (!traffic || !traffic.length) return false;
    for (let i = 0; i < traffic.length; i++) {
      const t = Number(traffic[i]);
      if (lambda === 1310 || lambda === 1550) {
        // the 1310/1550 port is unfiltered: any traffic in the O..U band (1260-1650 nm,
        // e.g. 1490 GPON downstream or 1577 XGS-PON) reaches the receiver
        if (t >= 1260 && t <= 1650) return true;
      } else {
        // 1625 / 1650 out-of-band test ports are filtered: only traffic at the test wavelength hurts
        if (Math.abs(t - lambda) <= 15) return true;
      }
    }
    return false;
  }

  function chooseN(st, wDisp) {
    if (typeof st.points === 'number' && isFinite(st.points)) return Math.max(16, Math.min(1 << 21, Math.round(st.points)));
    // dx <= W/2 is the spec minimum; W/8 keeps reflective peaks honest when n allows
    const nIdeal = Math.ceil(st.rangeM / (wDisp / 8));
    return Math.max(2000, Math.min(65536, nIdeal));
  }

  function createAcquisition(link, settings, opts) {
    const st = resolveSettings(settings);
    opts = opts || {};
    const noiseless = !!opts.noiseless;
    const lam = st.lambda;
    const rxp = rxParams(st.pulseNs);
    const wDisp = rxp.wOpl / st.ior;
    const n = chooseN(st, wDisp);
    const dx = st.rangeM / n;
    const du = dx * st.ior;
    // noise (instrument property, referenced to the default backscatter coefficient)
    const lRef = Math.pow(10, (atLambda(DEFAULT_BSC, lam) + 10 * Math.log10(st.pulseNs)) / 10);
    const dr180 = dynamicRange(lam, st.pulseNs, 180);
    const sigma180 = lRef * Math.pow(10, -dr180 / 5);
    const sigma1 = sigma180 * Math.sqrt(180);           // std at 1 s of averaging
    const sigmaFinal = sigma1 / Math.sqrt(st.avgSec);

    const plan = walkLink(link, st);
    // ghosts (first order) for every reflective pair i<j on a common path
    const ghosts = [];
    const refls = plan.refls;
    const undersample = Math.min(1, rxp.wOpl / du);
    const gThresh = sigmaFinal / 10;
    for (let j = 0; j < refls.length; j++) {
      const rj = refls[j];
      const kj = rj.key + '/';
      for (let i = 0; i < refls.length; i++) {
        if (i === j) continue;
        const ri = refls[i];
        if (!(ri.u < rj.u)) continue;
        if (kj.indexOf(ri.key + '/') !== 0) continue;
        const Tij = rj.T1 / ri.T1 / Math.sqrt(ri.tSelf);
        const G = ri.R * rj.R * rj.R * rj.T1 * rj.T1 * Tij * Tij;
        if (G * undersample < gThresh) continue;
        const ug = 2 * rj.u - ri.u;
        plan.deltas.push({ u: ug, w: G });
        ghosts.push({ x: ug / st.ior, levelDb: 5 * Math.log10(G), from: ri.label, to: rj.label, main: ri.main && rj.main });
      }
    }
    const rendered = renderClean(plan, st, n, du, rxp, sigma180);
    const clean = rendered.clean;
    const live = inBandLive(link && link.traffic, lam);
    const warnings = [];
    if (live) warnings.push('Live fiber detected at ' + lam + ' nm');
    const mainEndDisp = plan.mainEndU / st.ior;
    if (mainEndDisp > st.rangeM) warnings.push('Range shorter than fiber length');

    const lDC = live ? RX.liveFrac * L_SAT : 0;
    const bsFirst = plan.firstBs !== null ? plan.firstBs : atLambda(DEFAULT_BSC, lam);
    const bsLevelDb = 0.5 * (bsFirst + 10 * Math.log10(st.pulseNs)) - (st.frontLoss || 0);
    const truth = {
      events: plan.truth,
      endX: mainEndDisp,
      ghosts: ghosts,
      branchEnds: plan.branchEnds
    };
    const rng = mulberry32((st.seed >>> 0) ^ 0x5BD1E995);
    const B = new Float64Array(n);
    let Bt = 0.25;
    if (!noiseless) addGaussian(rng, B, n, Math.sqrt(0.25));

    const acq = {
      elapsed: 0,
      done: false,
      n: n, dx: dx,
      settings: st,
      link: link,
      clean: clean,
      step: function (simSeconds) {
        const dt = Math.max(0, +simSeconds || 0);
        acq.elapsed = Math.min(st.avgSec, acq.elapsed + dt);
        acq.done = acq.elapsed >= st.avgSec - 1e-9;
        if (!noiseless && acq.elapsed > Bt) {
          addGaussian(rng, B, n, Math.sqrt(acq.elapsed - Bt));
          Bt = acq.elapsed;
        }
        return acq;
      },
      result: function () {
        const t = Math.max(0.25, Bt);
        const sig = noiseless ? 0 : sigma1 / Math.sqrt(t);
        const trace = new Float32Array(n);
        const floorV = noiseless ? sigma180 * 1e-3 : 0.02 * sig;
        const kb = noiseless ? 0 : sigma1 / t;
        const kl = (noiseless || !live) ? 0 : RX.liveNoise * lDC / Math.sqrt(t);
        const kk = kb + kl;
        // Values at or near zero (|L + noise| < 0.02 sigma) get a seeded, log-uniform depth in
        // [0.02, 0.5] sigma, so the downward spikes have a ragged bottom like a real noise floor
        // (a hard clamp would draw a flat edge). The depth follows the Brownian state, so it is
        // deterministic by seed and evolves as the trace averages.
        const LN25 = Math.log(25);
        for (let k = 0; k < n; k++) {
          const bk = B[k];
          let v = clean[k] + lDC + kk * bk;
          if (v < 0) v = -v;
          if (v < floorV) {
            if (noiseless) v = floorV;
            else {
              let u = (Math.abs(bk) * 7919.1234567 + k * 0.6180339887) % 1;
              if (!(u >= 0)) u = 0.5;
              v = floorV * Math.exp(u * LN25);
            }
          }
          if (v > L_SAT) v = L_SAT;
          trace[k] = 5 * Math.log10(v);
        }
        return {
          trace: trace,
          dx: dx,
          n: n,
          rangeM: st.rangeM,
          settings: Object.assign({}, st),
          bsLevelDb: bsLevelDb,
          noiseRmsDb: noiseless ? 5 * Math.log10(sigma180 * 1e-3) : 5 * Math.log10(sig),
          satLevelDb: SAT_DB,
          pulseWidthM: wDisp,
          liveDetected: live,
          warnings: warnings.slice(),
          truth: truth,
          elapsed: acq.elapsed,
          rx: {
            tauLpM: rxp.boxOpl / st.ior,   // receiver settle scale: stage width (3 stages settle in 3x)
            boxM: rxp.boxOpl / st.ior,
            nBox: RX.nBox,
            sigmaGM: rxp.sigGOpl / st.ior,
            tauRecM: rxp.tauRecOpl / st.ior,
            peakFactor: peakFactor(st.pulseNs),
            kTail: RX.kTail
          }
        };
      }
    };
    return acq;
  }

  // Receiver description for a pulse, as attached to simulated results (res.rx), in display metres.
  // Lets imported traces (e.g. .sor files) carry the same model for analyze() and measure.*.
  function rxModel(pulseNs, ior) {
    const p = rxParams(pulseNs), n = ior || 1.4682;
    return { tauLpM: p.boxOpl / n, boxM: p.boxOpl / n, nBox: RX.nBox, sigmaGM: p.sigGOpl / n, tauRecM: p.tauRecOpl / n,
      peakFactor: peakFactor(pulseNs), kTail: RX.kTail };
  }

  function simulate(link, settings, opts) {
    const acq = createAcquisition(link, settings, opts);
    acq.step(acq.settings.avgSec);
    return acq.result();
  }

  // ------------------------------------------------------------------ analysis helpers
  // Scratch-buffer pool for the analysis (synchronous; results never reference pooled memory)
  const _pool = {};
  function pooled(name, len, Ctor) {
    const C = Ctor || Float64Array;
    let b = _pool[name];
    if (!b || b.length < len || !(b instanceof C)) { b = new C(Math.max(len, 1024)); _pool[name] = b; }
    return b.subarray(0, len);
  }
  function Prefix(y, name) {
    const n = y.length;
    const S = name ? pooled(name + 'S', n + 1) : new Float64Array(n + 1);
    const SK = name ? pooled(name + 'K', n + 1) : new Float64Array(n + 1);
    const SS = name ? pooled(name + 'Q', n + 1) : new Float64Array(n + 1);
    S[0] = 0; SK[0] = 0; SS[0] = 0;
    for (let k = 0; k < n; k++) {
      const v = y[k];
      S[k + 1] = S[k] + v;
      SK[k + 1] = SK[k] + k * v;
      SS[k + 1] = SS[k] + v * v;
    }
    return { S: S, SK: SK, SS: SS, n: n };
  }
  // LSA fit over samples [a, b). Returns {a, b, N, slope (per sample), c (value at k=a), v (resid var)}
  function fitWin(pf, a, b) {
    a = Math.max(0, Math.floor(a)); b = Math.min(pf.n, Math.floor(b));
    const N = b - a;
    if (N <= 0) return null;
    const Sy = pf.S[b] - pf.S[a];
    if (N === 1) return { a: a, b: b, N: 1, slope: 0, c: Sy, v: 0, sxx: 0 };
    const Sty = (pf.SK[b] - pf.SK[a]) - a * Sy;
    const St = N * (N - 1) / 2;
    const Stt = (N - 1) * N * (2 * N - 1) / 6;
    const den = N * Stt - St * St;
    const beta = (N * Sty - St * Sy) / den;
    const alpha = (Sy - beta * St) / N;
    const Syy = pf.SS[b] - pf.SS[a];
    let v = N > 2 ? (Syy - alpha * Sy - beta * Sty) / (N - 2) : 0;
    if (!(v > 0)) v = 0;
    return { a: a, b: b, N: N, slope: beta, c: alpha, v: v, sxx: Stt - St * St / N };
  }
  function fitVal(f, k) { return f.c + f.slope * (k - f.a); }
  function fitVarM(f, k, v) { // variance of the fitted value at k for per-sample variance v
    if (f.N < 2) return v;
    const tb = (f.N - 1) / 2;
    const t = k - f.a;
    return v * (1 / f.N + (f.sxx > 0 ? (t - tb) * (t - tb) / f.sxx : 0));
  }
  const CHI_MAX = 2.2;
  const MISFIT_DB = 0.006;   // tolerated fit misfit (tiny neighbouring events)
  const MISFIT_DEFAULT_DB = MISFIT_DB;
  const MAX_ATT_DBKM = 3.0;  // steeper windows are not plain backscatter (tails, crush)
  function movingAvg(y, h, name) { // centred, half-width h samples
    const n = y.length, out = name ? pooled(name, n) : new Float64Array(n);
    const S = pooled('_maS', n + 1);
    S[0] = 0;
    for (let k = 0; k < n; k++) S[k + 1] = S[k] + y[k];
    for (let k = 0; k < n; k++) {
      const a = Math.max(0, k - h), b = Math.min(n, k + h + 1);
      out[k] = (S[b] - S[a]) / (b - a);
    }
    return out;
  }

  function reflFromH(H, bsc, pulseNs, pf) {
    const x = Math.pow(10, H / 5) - 1;
    if (!(x > 0)) return null;
    return bsc + 10 * Math.log10(pulseNs / (pf || 1)) + 10 * Math.log10(x); // displayed excess = pf x ideal
  }

  // Exact spread of the displayed dB value D = 5 log10(max(|r + N|, 0.02)) for a signal r
  // (in units of the RMS noise) with N ~ N(0,1): the small-noise value 2.17/r badly
  // underestimates it at low SNR. Table in log r, built once by quadrature.
  let _sdTab = null;
  const SD_R0 = 0.25, SD_R1 = 4000, SD_NT = 64;
  function buildSdTab() {
    const tab = new Float64Array(SD_NT);
    const NQ = 1600, lo = -7, hi = 7, h = (hi - lo) / NQ;
    const dLo = 5 * Math.log10(0.02) + 2.5 * Math.log10(25), dVar = Math.pow(5 * Math.log10(25), 2) / 12;
    for (let t = 0; t < SD_NT; t++) {
      const r = SD_R0 * Math.pow(SD_R1 / SD_R0, t / (SD_NT - 1));
      let s0 = 0, s1 = 0, s2 = 0;
      for (let q = 0; q <= NQ; q++) {
        const x = lo + q * h;
        const w = Math.exp(-0.5 * x * x) * (q === 0 || q === NQ ? 0.5 : 1);
        const v = Math.abs(r + x);
        if (v < 0.02) { // display maps these to a log-uniform depth in [0.02, 0.5] sigma
          s0 += w; s1 += w * dLo; s2 += w * (dLo * dLo + dVar);
        } else {
          const d = 5 * Math.log10(v);
          s0 += w; s1 += w * d; s2 += w * d * d;
        }
      }
      const mu = s1 / s0;
      tab[t] = Math.sqrt(Math.max(0, s2 / s0 - mu * mu));
    }
    return tab;
  }
  function dbSpread(r) { // r = signal / RMS noise (linear)
    if (r >= SD_R1) return 2.1715 / r;
    if (!_sdTab) _sdTab = buildSdTab();
    if (r <= SD_R0) return _sdTab[0];
    const u = Math.log(r / SD_R0) / Math.log(SD_R1 / SD_R0) * (SD_NT - 1);
    const i = Math.min(SD_NT - 2, Math.floor(u)), f = u - i;
    return _sdTab[i] + f * (_sdTab[i + 1] - _sdTab[i]);
  }

  // Normalised response of the displayed trace (sample units) to a unit backscatter
  // density step at a sample centre: rect pulse, Gaussian broadening, cell smoothing and
  // the discrete receiver IIR, exactly as rendered. Returns {h, pre, T}: h[t + pre].
  const _hCache = {};
  function stepResponse(wS, sgS, tauS) { // tauS: receiver stage width in samples
    const key = wS.toFixed(4) + ':' + sgS.toFixed(4) + ':' + tauS.toFixed(4);
    if (_hCache[key]) return _hCache[key];
    const pre = Math.ceil(4 * sgS) + 2;
    const T = Math.ceil(wS + RX.nBox * tauS + 5 * sgS) + 4;
    const N = pre + T + 2;
    const d = new Float64Array(N);
    for (let i = pre; i < N; i++) d[i] = 1;
    d[pre] = 0.5;
    const P = new Float64Array(N + 1);
    const pref = function (arr) { P[0] = 0; for (let i = 0; i < N; i++) P[i + 1] = P[i] + arr[i]; };
    const F = function (arr, q) {
      const t = q + 0.5;
      if (t <= 0) return 0;
      if (t >= N) return P[N] + (t - N);
      const i = Math.floor(t);
      return P[i] + (t - i) * arr[i];
    };
    let cur = new Float64Array(N);
    pref(d);
    for (let k = 0; k < N; k++) cur[k] = (F(d, k) - F(d, k - wS)) / Math.max(wS, 1e-9);
    const wg = 2 * sgS;
    if (wg > 0.25) {
      for (let pass = 0; pass < 3; pass++) {
        const nx = new Float64Array(N);
        pref(cur);
        for (let k = 0; k < N; k++) nx[k] = (F(cur, k + wg / 2) - F(cur, k - wg / 2)) / wg;
        cur = nx;
      }
    }
    if (tauS > 0.25) {
      for (let pass = 0; pass < RX.nBox; pass++) {
        const nx = new Float64Array(N);
        pref(cur);
        for (let k = 0; k < N; k++) nx[k] = (F(cur, k) - F(cur, k - tauS)) / tauS;
        cur = nx;
      }
    }
    const h = cur;
    const r = { h: h, pre: pre, T: T };
    _hCache[key] = r;
    return r;
  }

  // ------------------------------------------------------------------ reflection amplitude fit
  // Templates of the rendered response on the sample grid (sample units), for an event at
  // fractional sample offset o/NOFF: g = reflection of unit rect height, h = unit backscatter
  // step. Built with exactly the rendering chain (cell split, rect, Gaussian passes, IIR).
  const TPL_NOFF = 8;
  const _tplCache = {};
  function renderTpl(d, N, wS, sgS, tauS, tail) {
    const P = new Float64Array(N + 1);
    const F = function (arr, q, tl) {
      const t = q + 0.5;
      if (t <= 0) return 0;
      if (t >= N) return P[N] + (t - N) * tl;
      const i = Math.floor(t);
      return P[i] + (t - i) * arr[i];
    };
    const pref = function (arr) { P[0] = 0; for (let i = 0; i < N; i++) P[i + 1] = P[i] + arr[i]; };
    pref(d);
    let cur = new Float64Array(N);
    for (let k = 0; k < N; k++) cur[k] = F(d, k, tail) - F(d, k - wS, tail);
    let far = tail * wS;
    const wg = 2 * sgS;
    if (wg > 0.25) {
      for (let pass = 0; pass < 3; pass++) {
        const nx = new Float64Array(N);
        pref(cur);
        for (let k = 0; k < N; k++) nx[k] = (F(cur, k + wg / 2, far) - F(cur, k - wg / 2, far)) / wg;
        cur = nx;
      }
    }
    if (tauS > 0.25) { // receiver: cascaded causal moving averages of width tauS samples
      for (let pass = 0; pass < RX.nBox; pass++) {
        const nx = new Float64Array(N);
        pref(cur);
        for (let k = 0; k < N; k++) nx[k] = (F(cur, k, far) - F(cur, k - tauS, far)) / tauS;
        cur = nx;
      }
    }
    if (tail > 0) for (let k = 0; k < N; k++) cur[k] /= far;
    return cur;
  }
  // kap: decay of the backscatter density per sample (linear, from the baseline slope), so
  // the attenuation inside a long pulse is rendered exactly rather than approximated.
  function templates(wS, sgS, tauS, kap) {
    const kq = Math.round(kap * 1e5) / 1e5;
    const key = wS.toFixed(4) + ':' + sgS.toFixed(4) + ':' + tauS.toFixed(4) + ':' + kq;
    if (_tplCache[key]) return _tplCache[key];
    const pre = Math.ceil(4 * sgS) + 3;
    const T = Math.ceil(wS + RX.nBox * tauS + 5 * sgS) + 6;
    const N = pre + T + 2;
    const Nr = N + Math.ceil(2 * sgS) + 4; // render margin for the centred Gaussian passes
    const g = [], h = [];
    let gPeak = 0;
    for (let o = 0; o < TPL_NOFF; o++) {
      const f = o / TPL_NOFF;
      const d = new Float64Array(Nr);
      d[pre] += 1 - f; d[pre + 1] += f;
      g.push(renderTpl(d, Nr, wS, sgS, tauS, 0));
      // backscatter step: density exp(-kap (u - q)) for u >= q, integrated per cell
      const sd = new Float64Array(Nr);
      const q = pre + f;
      for (let k = 0; k < Nr; k++) {
        const lo = Math.max(k - 0.5, q), hi = k + 0.5;
        if (hi <= lo) continue;
        sd[k] = kq > 1e-9 ? (Math.exp(-kq * (lo - q)) - Math.exp(-kq * (hi - q))) / kq : hi - lo;
      }
      const hr = renderTpl(sd, Nr, wS, sgS, tauS, 0);
      for (let k = 0; k < Nr; k++) hr[k] /= wS;
      h.push(hr);
      if (o === 0) { let mx = 0; for (let k = 0; k < N; k++) if (g[0][k] > g[0][mx]) mx = k; gPeak = mx - pre; }
    }
    const r = { pre: pre, T: T, N: N, g: g, h: h, gPeak: gPeak };
    const keys = Object.keys(_tplCache);
    if (keys.length > 64) delete _tplCache[keys[0]];
    _tplCache[key] = r;
    return r;
  }
  // Least-squares fit around an approximate position, relative to B0 = backscatter level at the
  // event (base at z + W/2):  (trace - base)/B0 = a g - c h   (mid-fibre), or
  //                            trace/B0 = a g + c h           (front: the fibre starts at z = 0).
  // a = reflection rect height / backscatter (IEC: R = bsc + 10 log tau + 10 log a), c = the
  // fractional backscatter drop (loss). Clipped samples are excluded. Returns {a, c, z} or null.
  function fitReflection(trace, n, wS, sgS, tauS, base, kLo, kHi, satDb, front, jStop) {
    const jEnd = jStop !== undefined && jStop !== null ? Math.min(n, jStop) : n;
    const kap = Math.max(0, -0.4605170186 * (base(1) - base(0)));
    const tp = templates(wS, sgS, tauS, kap);
    let best = null;
    for (let k = kLo; k <= kHi; k++) {
      for (let o = 0; o < TPL_NOFF; o++) {
        if (front && (k !== 0 || o !== 0)) continue;
        const g = tp.g[o], h = tp.h[o];
        const z = k + o / TPL_NOFF;
        const B0 = Math.exp(0.4605170186 * base(z + 0.5 * wS));
        let sgg = 0, shh = 0, sgh = 0, sgr = 0, shr = 0, srr = 0, cnt = 0;
        for (let t = 0; t < tp.N; t++) {
          const j = k - tp.pre + t;
          if (j < 0 || j >= jEnd) continue;
          const yv = trace[j];
          if (yv >= satDb - 0.05) continue;
          const r = (Math.exp(0.4605170186 * yv) - (front ? 0 : Math.exp(0.4605170186 * base(j)))) / B0;
          const gv = g[t], hv = front ? h[t] : -h[t];
          sgg += gv * gv; shh += hv * hv; sgh += gv * hv; sgr += gv * r; shr += hv * r; srr += r * r; cnt++;
        }
        const det = sgg * shh - sgh * sgh;
        if (cnt < 4 || !(det > 1e-12)) continue;
        const a = (sgr * shh - shr * sgh) / det, c = (shr * sgg - sgr * sgh) / det;
        const rss = srr - a * sgr - c * shr;
        if (!best || rss < best.rss) best = { a: a, c: c, z: z, rss: rss, seA: Math.sqrt(Math.max(rss, 0) / Math.max(1, cnt - 2) * shh / det) };
      }
    }
    return best && best.a > 0 ? best : null;
  }
  // LSA line on raw samples [a, b) (no prefix sums), as {slope, c, a} usable with fitVal
  function lineFit(trace, a, b) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0, N = 0;
    for (let k = a; k < b; k++) { const t = k - a; sx += t; sy += trace[k]; sxx += t * t; sxy += t * trace[k]; N++; }
    if (N < 2) return null;
    const sl = (N * sxy - sx * sy) / (N * sxx - sx * sx);
    return { a: a, slope: sl, c: (sy - sl * sx) / N, N: N };
  }

  // ------------------------------------------------------------------ analyze
  // Oversampled traces (pulse wider than ~12 samples) are analysed on a linear block
  // average with ~8 samples per pulse width, as OTDR firmware effectively does; reflective
  // peak heights are re-read from the full-resolution trace and positions mapped back.
  // Level of the noise-floor band. Simulated results: the per-sample RMS noise. Imported traces can
  // carry res.floorDb separately, since their per-sample noise at backscatter levels (receiver
  // bandwidth, processing) is not what the noise tail shows.
  function floorLevelOf(res) {
    const v = res && res.floorDb;
    return typeof v === 'number' && isFinite(v) ? v : res.noiseRmsDb;
  }
  function misfitOf(res) {
    const v = res && res.misfitDb;
    return typeof v === 'number' && isFinite(v) && v >= 0 ? v : MISFIT_DEFAULT_DB;
  }
  function satLevelOf(res) {
    const v = res && res.satLevelDb;
    return typeof v === 'number' && isFinite(v) ? v : SAT_DB;
  }
  // [backscatter-api local patch, docs/BUILD.md] steepest slope still read as fibre backscatter: imported
  // traces can carry their own (multimode fibre at 850 nm is up to 3.5 dB/km cabled); default MAX_ATT_DBKM
  function maxAttOf(res) {
    const v = res && res.maxAttDbKm;
    return typeof v === 'number' && isFinite(v) && v > 0 ? v : MAX_ATT_DBKM;
  }
  function analyze(res, opts) {
    const wS0 = res.pulseWidthM / res.dx;
    const D = wS0 > 12 ? Math.floor(wS0 / 8) : 1;
    if (D < 2) return analyzeCore(res, opts);
    const n2 = Math.floor(res.n / D);
    const tr = pooled('dec', n2, Float32Array);
    const y = res.trace;
    for (let i = 0; i < n2; i++) {
      let acc = 0;
      for (let j = i * D, e = j + D; j < e; j++) acc += Math.exp(0.4605170186 * y[j]);
      tr[i] = 5 * Math.log10(acc / D);
    }
    const r2 = Object.assign({}, res, {
      trace: tr, n: n2, dx: res.dx * D,
      noiseRmsDb: res.noiseRmsDb - 2.5 * Math.log10(D),
      _floorDb: floorLevelOf(res), _x0: 0.5 * (D - 1) * res.dx, _decim: D, _orig: res
    });
    return analyzeCore(r2, opts);
  }
  function analyzeCore(res, opts) {
    // level-independent spread allowed on top of the noise model: imported traces can carry their
    // own (fading, ripple, quantization of a real unit); simulated results use the default
    const MISFIT_DB = misfitOf(res);
    const MAX_ATT_DBKM = maxAttOf(res); // [backscatter-api local patch]
    // clip level of this record: simulated results carry SAT_DB; imported traces (e.g. .sor files)
    // carry their own, since their dB scale has an arbitrary zero
    const SATD = satLevelOf(res), LSAT = Math.pow(10, SATD / 5);
    const o = Object.assign({ spliceThreshold: 0.05, reflThreshold: -72, endThreshold: 3.0, launchM: 0,
      splitterThreshold: 5.0, z: 3.2 }, opts || {});
    const y = res.trace, n = res.n, dx = res.dx, st = res.settings;
    const out = { events: [], endX: 0, totalLoss: 0, sections: [], warnings: [] };
    if (res.liveDetected) {
      out.warnings.push('Live fiber detected: analysis aborted');
      return out;
    }
    const W = res.pulseWidthM;
    const rx = res.rx || { tauLpM: 0.3 * W, sigmaGM: 0, tauRecM: W, peakFactor: 1 };
    const wS = W / dx;
    const tauS = rx.tauLpM / dx;
    const sgS = rx.sigmaGM / dx;
    const gL = 1 + Math.ceil(2.5 * sgS);
    const wR = Math.ceil(wS + 3 * tauS + 2.5 * sgS) + 1;
    const wP = Math.ceil(wS + 2 * tauS + 2 * sgS) + 2;
    const m = Math.max(24, Math.ceil(4 * wS));
    const noiseDb = res.noiseRmsDb;                                   // per-sample RMS noise (display dB)
    const floorDb = res._floorDb !== undefined ? res._floorDb : floorLevelOf(res); // level of the noise floor band
    const X0 = res._x0 || 0;                                          // display offset of sample 0
    const DEC = res._decim || 1, yOrig = res._orig ? res._orig.trace : null;
    const dxOut = res._orig ? res._orig.dx : res.dx;
    function peakVal(pIdx) { // highest full-resolution sample around decimated index pIdx
      if (DEC < 2) return y[pIdx];
      let mx = -1e9;
      const a = Math.max(0, (pIdx - 1) * DEC), b = Math.min(yOrig.length, (pIdx + 2) * DEC);
      for (let j = a; j < b; j++) if (yOrig[j] > mx) mx = yOrig[j];
      return mx;
    }
    // reflection amplitude from a fit of the receiver's own response on the full-resolution
    // trace (compensates pulse broadening, receiver bandwidth, sampling and the event's loss)
    const yT = DEC > 1 ? yOrig : y, nT = yT.length, dT = dxOut;
    const wST = W / dT, sgST = rx.sigmaGM / dT, tauST = rx.tauLpM / dT;
    function fitRefl(fBase, xAna, front, jStopAna) { // fBase: LSA line in analysis samples; xAna: position (analysis samples)
      const base = function (j) { return fitVal(fBase, (j * dT - X0) / dx); };
      const xt = (xAna * dx + X0) / dT;
      const kLo = front ? 0 : Math.max(0, Math.floor(xt) - 2 - Math.ceil(0.15 * wST));
      const kHi = front ? 0 : Math.floor(xt) + 2;
      const jStop = jStopAna !== undefined && jStopAna >= 0 ? Math.floor((jStopAna * dx + X0) / dT) : undefined;
      const r = fitReflection(yT, nT, wST, sgST, tauST, base, kLo, kHi, SATD, front, jStop);
      if (!r) return null;
      return { refl: st.bsc + 10 * Math.log10(st.pulseNs) + 10 * Math.log10(r.a), x: (r.z * dT - X0) / dx, tA: r.a / Math.max(1e-12, r.seA) };
    }
    const pf = Prefix(y, 'pf');
    const ysN = movingAvg(y, Math.max(4, Math.floor(m / 2)), 'ysN');
    const ysS = movingAvg(y, Math.max(0, Math.round(wS / 4)), 'ysS');
    const pk = rx.peakFactor || 1;
    // receiver lag: centroid of the cascaded causal moving averages (in samples)
    const lagArea = (tauS > 0.25 ? RX.nBox * tauS / 2 : 0);
    // Gaussian (laser) tail: samples beyond which the broadening leaves less than fraction f
    function gTail(f) { const ff = Math.max(1e-15, Math.min(0.5, f)); return sgS * Math.sqrt(Math.max(0, -2 * Math.log(ff * 2.5066))); }
    const settleAll = RX.nBox * tauS;                                 // compact receiver settle
    const HR = stepResponse(wS, sgS, tauS);
    const hPre = HR.pre, hT = HR.T, hArr = HR.h;
    const hLen = hPre + hT;
    function hAt(t) { // step response at fractional sample offset t
      const u = t + hPre;
      if (u <= 0) return 0;
      if (u >= hLen - 1) return u >= hLen ? 1 : hArr[hLen - 1];
      const i = Math.floor(u), f = u - i;
      return hArr[i] + f * (hArr[i + 1] - hArr[i]);
    }
    // model time (samples after the event position) at which a reflection's linear excess
    // first reaches fraction f of its peak. A reflection is a density delta, so its response
    // is the derivative of the backscatter step response (the step response is a W ramp).
    const gRefl = [];
    let gMax = 0;
    for (let t = -hPre; t <= hT; t += 0.25) { const g = hAt(t + 0.5) - hAt(t - 0.5); gRefl.push([t, g]); if (g > gMax) gMax = g; }
    function footLag(f) {
      const target = f * gMax;
      for (let i = 1; i < gRefl.length; i++) {
        if (gRefl[i][1] >= target) {
          const a0 = gRefl[i - 1], a1 = gRefl[i];
          return a0[0] + (a1[0] - a0[0]) * (target - a0[1]) / Math.max(1e-12, a1[1] - a0[1]);
        }
      }
      return 0;
    }

    // local dB noise at level L (display dB)
    // dB spread of one sample at a given display level: table linear in (level - noiseDb)
    const SDT_LO = -8, SDT_STEP = 0.05, SDT_N = 1800;
    const sdTab = new Float64Array(SDT_N + 1);
    for (let i = 0; i <= SDT_N; i++) sdTab[i] = dbSpread(Math.exp(0.4605170186 * (SDT_LO + i * SDT_STEP)));
    function sigDbAt(level) {
      const u = (level - noiseDb - SDT_LO) / SDT_STEP;
      if (u <= 0) return sdTab[0];
      if (u >= SDT_N) return 2.1715 * Math.exp(-0.4605170186 * (level - noiseDb));
      const i = u | 0;
      return sdTab[i] + (u - i) * (sdTab[i + 1] - sdTab[i]);
    }

    // saturated samples and the receiver's recovery tail after them are not backscatter
    // (a clipped plateau is flat and a long-pulse recovery tail slopes like a lossy fibre)
    const lastSat = pooled('lastSat', n, Int32Array);
    { let ls = -1; for (let k = 0; k < n; k++) { if (y[k] >= SATD - 0.5) ls = k; lastSat[k] = ls; } }
    const tauRecS = (rx.tauRecM || W) / dx;
    // A real receiver leaves a slow recovery tail after any strong reflection, not only after a
    // clipped one (gain-stitched traces show no flat top; a far-end reflection can be weaker than the
    // near backscatter). Optional, measured on real traces (simulated results do not set them):
    //   rx.tailRel  tail amplitude at the peak as a fraction of the peak's linear power
    //   rx.tailMinH reflection height (dB over the backscatter) from which the tail matters
    // Such a reflection gets the saturation-tail handling with its own amplitude, and is tail until
    // it falls below 1 % of the level (under the splice threshold).
    const tailRel = typeof rx.tailRel === 'number' && rx.tailRel > 0 && isFinite(rx.tailRel) ? rx.tailRel : null;
    const tailMinH = typeof rx.tailMinH === 'number' && isFinite(rx.tailMinH) ? rx.tailMinH
      : (tailRel !== null ? Math.max(1, 5 * Math.log10(0.01 / tailRel)) : null);
    const satAmp = pooled('satAmp', n);
    satAmp.fill(0);
    function overloads(H, sat) { return sat || (tailMinH !== null && H >= tailMinH); }
    function markTail(p) { // the reflection at peak p overloads: its peak and what follows are tail
      const top = y[p] - 0.5;
      let pe = p;
      for (let j = p; j < Math.min(n, p + wP + 2); j++) if (y[j] >= top) pe = j;
      const amp = tailRel !== null ? tailRel * Math.pow(10, peakVal(p) / 5) : (rx.kTail || 0.1) * 10 * LSAT;
      for (let k = pe; k < n; k++) if (lastSat[k] < pe) { lastSat[k] = pe; satAmp[k] = amp; }
    }
    function inSatTail(a, b, lvl) {
      const kb = Math.max(0, Math.min(n - 1, b - 1));
      const ls = lastSat[kb];
      if (ls < 0) return false;
      if (ls >= a) return true;
      const Lb = Math.pow(10, lvl / 5);
      if (satAmp[kb] > 0) return a - ls < tauRecS * Math.log(Math.max(1, 100 * satAmp[kb] / Lb));
      const len = tauRecS * Math.log(Math.max(Math.E, 20 * (rx.kTail || 0.1) * 10 * LSAT / Lb));
      return a - ls < len;
    }

    // --- noise start kN: first sustained run in the noise
    let kN = n;
    {
      const thr = floorDb + 1.5;
      let run = 0;
      const need = Math.max(8, m);
      // a run that reaches the end of the record also counts when it is shorter than the
      // usual window (long pulses on a short range leave only a few pulse widths of floor)
      for (let k = wP; k < n; k++) {
        if (ysN[k] < thr) { run++; if (run >= need) { kN = k - run + 1; break; } }
        else run = 0;
      }
      if (kN === n) {
        // terminal run on the lightly smoothed trace (the wide smoother reaches back into
        // the signal when only a few pulse widths of floor are left before the record ends)
        let r2 = 0;
        for (let k = n - 1; k >= wP && y[k] < floorDb + 3.0; k--) r2++;
        if (r2 >= Math.max(4, Math.ceil(Math.min(m, 0.5 * wS)))) kN = n - r2;
      }
    }

    // --- analysable limit for non-reflective events: within 4 dB of the floor the dB trace is
    // lifted by the noise (log bias) and steps / gains there are not trustworthy
    let kA = kN;
    {
      const thr = floorDb + 4.0;
      let run = 0;
      const need = Math.max(8, m);
      for (let k = wP; k < n; k++) {
        if (ysN[k] < thr) { run++; if (run >= need) { kA = Math.min(kN, k - run + 1); break; } }
        else run = 0;
      }
      if (kA > kN) kA = kN;
    }

    // --- dead-zone end search after a peak (curvature test)
    const minWin = Math.max(10, Math.ceil(1.5 * wS));
    // test a window [j, e) for clean backscatter (used by the dead-zone search)
    function dzWindowOk(j, e) {
      const f = fitWin(pf, j, e);
      const Nw = e - j;
      const q = Math.max(3, Math.floor(Nw / 4));
      const l0 = fitVal(f, j), l1 = fitVal(f, e - 1);
      const headMean = (pf.S[j + q] - pf.S[j]) / q, tailMean = (pf.S[e] - pf.S[e - q]) / q;
      if (headMean < floorDb + 3.5) return -1;          // the trace has reached the noise floor
      if (tailMean < floorDb + 3.5) return 0;           // runs into the noise: not clean here
      if (Math.min(l0, l1) < floorDb + 3) return 0;     // still falling, keep searching
      if (inSatTail(j, e, Math.min(l0, l1))) return 0;  // clipped, or still recovering
      const sdb = Math.max(sigDbAt(Math.min(l0, l1)), 0.0008);
      const r1 = (pf.S[j + q] - pf.S[j]) / q - (f.c + f.slope * (q - 1) / 2);
      const e0 = e - q;
      const r4 = (pf.S[e] - pf.S[e0]) / q - (f.c + f.slope * (e0 - j + (q - 1) / 2));
      const se = sdb / Math.sqrt(q) * 1.5;
      const first = (pf.S[j + 2] - pf.S[j]) / 2 - (f.c + f.slope * 0.5);
      const chiOk = f.v <= 2.5 * (sdb * sdb + MISFIT_DB * MISFIT_DB);
      const attKm = -f.slope / dx * 1000;
      const attSe = f.sxx > 0 ? sdb / Math.sqrt(f.sxx) / dx * 1000 : 0;
      const slopeOk = attKm < MAX_ATT_DBKM + 3 * attSe;
      return (chiOk && slopeOk && r1 - r4 <= Math.max(3 * se, 0.004) && first < Math.max(3 * sdb, 0.008)) ? 1 : 0;
    }
    // the receiver's own response bounds the dead zone from below: the reflection excess
    // (linear ratio r to backscatter) must have decayed to 0.5 % of the backscatter
    function dzMinFor(kEv, H) {
      const r = Math.max(0, Math.pow(10, H / 5) - 1);
      return Math.ceil(kEv + wS + settleAll + gTail(0.005 / Math.max(1e-9, r))) + 1;
    }
    // start of the next rise after peak p (a following reflection), or -1 within len samples
    function nextRise(p, len) {
      const nsm = 2 * Math.max(0, Math.round(wS / 4)) + 1;
      let i0 = Math.min(n - 1, p + Math.max(1, Math.ceil(0.5 * wS))), sMin = ysS[i0], iMin = i0;
      for (let i = i0; i < Math.min(kN, p + len); i++) {
        const v = ysS[i];
        if (v < sMin) { sMin = v; iMin = i; continue; }
        if (v - sMin > Math.max(1.0, 5 * sigDbAt(sMin) / Math.sqrt(nsm)) && !inSatTail(iMin, iMin + 1, sMin)) return iMin;
      }
      return -1;
    }
    function findDzEnd(p, limit, maxJ, jMin) {
      let j = Math.max(p + Math.max(1, Math.ceil(0.5 * wS)), jMin || 0);
      const step = Math.max(1, Math.floor(Math.min(m, minWin) / 8));
      const lens = [m, Math.floor(m / 2), Math.max(minWin, 12)];
      // a new rise while the tail is still decaying is the next event: the dead zone ends
      // before it (a long front ramp must not swallow a reflection a few pulse widths out)
      const nsm = 2 * Math.max(0, Math.round(wS / 4)) + 1;
      let iMin = Math.max(0, p + Math.max(1, Math.ceil(0.5 * wS))), sMin = ysS[Math.min(n - 1, iMin)], iScan = iMin;
      for (let it = 0; it < 20000; it++) {
        for (; iScan <= Math.min(j, limit - 1); iScan++) {
          const v = ysS[iScan];
          if (v < sMin) { sMin = v; iMin = iScan; continue; }
          if (v - sMin > Math.max(1.0, 5 * sigDbAt(sMin) / Math.sqrt(nsm)) && !inSatTail(iMin, iMin + 1, sMin)) {
            return { j: Math.max(p + 1, Math.min(j, iMin - gL - 4)), noisy: false, capped: true, blocked: true };
          }
        }
        if (j >= maxJ) return { j: Math.min(maxJ, limit), noisy: false, capped: true };
        // out of room: into the noise (the event ends the fibre), or at the record's edge
        if (limit - j < Math.max(12, Math.min(minWin, m))) return limit < n ? { j: j, noisy: true } : { j: j, noisy: false, edge: true };
        let ok = 0, noisy = false;
        for (let u = 0; u < 3 && !ok; u++) {
          const e = Math.min(j + lens[u], limit);
          if (e - j < 12) continue;
          const r = dzWindowOk(j, e);
          if (r < 0) { noisy = true; break; }
          ok = r;
        }
        if (noisy) return { j: j, noisy: true };
        if (ok) return { j: j, noisy: false };
        j += step;
      }
      return { j: j, noisy: false };
    }
    function dzMaxFor(H, sat, baseDb, tailOnly) {
      const r = Math.max(1.0001, Math.pow(10, H / 5)) - 1; // linear peak/backscatter
      let len = 2.5 * wS + settleAll + gTail(1 / (40 * Math.max(1e-9, r))) + 3 * sgS + 4;
      if (tailOnly) {
        // overloading, unclipped reflection (measured tail): long enough for the tail to reach the
        // noise, since an end reflection has no backscatter behind it
        const amp = tailRel !== null ? tailRel * Math.pow(10, (H + baseDb) / 5) : (rx.kTail || 0.1) * 10 * LSAT;
        const Lr = Math.pow(10, Math.min(baseDb, floorDb + 3) / 5);
        len += (rx.tauRecM / dx) * Math.log(Math.max(1, 100 * amp / Lr));
      } else if (sat) {
        const Lb = Math.pow(10, baseDb / 5);
        const O = 10 * LSAT; // assume a strong overdrive
        len += (rx.tauRecM / dx) * Math.log(Math.max(Math.E, 20 * (rx.kTail || 0.1) * O / Lb));
      }
      return Math.ceil(len) + m;
    }

    // --- front event
    const events = [];
    let p0 = 0;
    // (only where the front's own response can peak: at long pulses a reflection a couple of
    // pulse widths out must not be taken for the front)
    let tPk = 0;
    for (let i = 0; i < gRefl.length; i++) if (gRefl[i][1] >= gMax) { tPk = gRefl[i][0]; break; }
    const p0Lim = Math.min(wP + gL + 2, Math.ceil(tPk + 0.25 * wS + 2 * sgS) + 2);
    for (let k = 0; k < Math.min(n, p0Lim); k++) if (y[k] > y[p0]) p0 = k;
    const sat0 = peakVal(p0) >= SATD - 0.05;
    const H0 = peakVal(p0) - res.bsLevelDb;
    const ovl0 = overloads(H0, sat0);
    if (ovl0 && !sat0) markTail(p0);
    const dzMin0 = Math.max(0, Math.min(kN - 1, dzMinFor(0, Math.max(0, H0))));
    let dz0 = findDzEnd(p0, kN, Math.min(kN, p0 + dzMaxFor(H0, ovl0, res.bsLevelDb, ovl0 && !sat0)), dzMin0);
    // no clean backscatter found after the front (long pulse on a short fibre, or an event
    // right after the front's own dead zone): scan on from the physical minimum instead
    if ((dz0.noisy || dz0.edge) && dz0.j > dzMin0 + 4 && kN - dzMin0 > 8) dz0 = { j: dzMin0, noisy: false, limited: true };
    const front = { k0: 0, kx: 0, p: p0, endK: dz0.j, type: 'reflective', refl: null, saturated: sat0, flags: ['front'], H: 0 };
    events.push(front);

    // --- reflective scan
    const zRefl = Math.max(4, Math.sqrt(2 * Math.log(Math.max(1, (kN - front.endK) / Math.max(4, wP)) / 0.2)));
    let k = front.endK;
    let endEv = null;
    let regStart = front.endK;
    if (dz0.noisy) { endEv = front; }
    if (dz0.limited) {
      // no clean backscatter after the front: a big reflection may sit inside the front's
      // dead zone (long pulse on a short fibre). Its foot is where it lifts the trace 1 dB
      // over the backscatter level, less the model lag for that fraction of its peak.
      const thrH = res.bsLevelDb + 1.0;
      let jh = -1;
      for (let j = Math.min(n - 1, p0 + wP); j < Math.min(kN, dzMin0 + minWin); j++) if (ysS[j] >= thrH) { jh = j; break; }
      if (jh > p0 + 1) {
        let j = jh;
        while (j - 1 > p0 + 1 && ysS[j - 1] >= thrH) j--;
        const d0 = ysS[j - 1] - thrH, d1 = ysS[j] - thrH;
        let xk = j - 1 + (d1 - d0 > 0 ? Math.max(0, Math.min(1, -d0 / (d1 - d0))) : 1);
        let p = j;
        for (let q = j; q < Math.min(kN, j + 2 * wP + 2); q++) if (y[q] > y[p]) p = q;
        const yPk = peakVal(p), sat = yPk >= SATD - 0.05, H = yPk - res.bsLevelDb;
        const rpk = Math.max(1e-6, Math.pow(10, H / 5) - 1);
        xk -= footLag(Math.min(0.95, (Math.pow(10, 1.0 / 5) - 1) / rpk));
        xk = Math.max(p0 + 1, xk);
        const ovl = overloads(H, sat);
        if (ovl && !sat) markTail(p);
        const dz = findDzEnd(p, kN, Math.min(kN, p + dzMaxFor(H, ovl, res.bsLevelDb, ovl && !sat)), Math.min(kN - 1, dzMinFor(xk, H)));
        const ev = { k0: Math.floor(xk), kx: xk, p: p, endK: dz.j, type: 'reflective', H: H, refl: reflFromH(H, st.bsc, st.pulseNs, pk),
          saturated: sat, flags: sat ? ['saturated', 'in-dead-zone'] : ['in-dead-zone'], base: res.bsLevelDb };
        events.push(ev);
        front.endK = Math.min(front.endK, Math.max(1, ev.k0 - 1));
        if (dz.noisy || (dz.edge && (sat || H >= o.endThreshold))) endEv = ev;
        else { k = Math.max(k, dz.j); regStart = Math.max(regStart, dz.j); }
      }
    }
    while (!endEv && k < kN - 2) {
      const a0 = Math.max(regStart, k - gL - m);
      const b0 = k - gL + 1;
      if (b0 - a0 < 4) { k++; continue; }
      // inline LSA (no allocation): value at k and residual variance
      const Nf = b0 - a0;
      const Syf = pf.S[b0] - pf.S[a0];
      const Styf = (pf.SK[b0] - pf.SK[a0]) - a0 * Syf;
      const Stf = Nf * (Nf - 1) / 2, Sttf = (Nf - 1) * Nf * (2 * Nf - 1) / 6;
      const betaf = (Nf * Styf - Stf * Syf) / (Nf * Sttf - Stf * Stf);
      const alphaf = (Syf - betaf * Stf) / Nf;
      const base = alphaf + betaf * (k - a0);
      let vf = Nf > 2 ? ((pf.SS[b0] - pf.SS[a0]) - alphaf * Syf - betaf * Styf) / (Nf - 2) : 0;
      if (!(vf > 0)) vf = 0;
      const sd = Math.max(Math.sqrt(vf), sigDbAt(base), 0.0015);
      const exc = y[k] - base;
      if (exc > Math.max(0.02, 3.5 * sd)) {
        const fl = fitWin(pf, a0, b0);
        // candidate: climb to the first local maximum of the lightly smoothed trace
        // (a weak reflection just ahead of a bright one must not be swallowed by it)
        const pe = Math.min(n - 1, k + wP);
        let ps = k;
        const tolC = Math.max(0.5 * sd, 0.002);
        while (ps < pe && ysS[ps + 1] >= ysS[ps] - tolC) ps++;
        let p = k;
        for (let j = k; j <= Math.min(pe, ps + Math.max(1, Math.ceil(wS / 4))); j++) if (y[j] > y[p]) p = j;
        const yPk = peakVal(p);
        const sat = yPk >= SATD - 0.05;
        const H = yPk - base;
        const need = Math.max(0.03, 5 * sd);
        // the peak must also stand out in the lightly smoothed trace (noise spikes do not)
        let psm = -1e9;
        for (let j = k; j <= pe; j++) if (ysS[j] > psm) psm = ysS[j];
        const nsm = 2 * Math.max(0, Math.round(wS / 4)) + 1;
        const smOk = psm - base >= Math.max(0.02, zRefl * sigDbAt(base) / Math.sqrt(nsm));
        // must come back down to (or below) the continuation of the backscatter line: a
        // reflection, not a gain step or a bend of the line (at long pulses the fibre slope
        // alone drops the trace by more than a weak peak's height within a few pulse widths)
        let fell = false;
        const fe = Math.min(n - 1, p + 4 * wP + 8);
        const exP = y[p] - fitVal(fl, p);
        for (let j = p; j <= fe; j++) if (y[j] - fitVal(fl, j) < exP - Math.max(0.5 * exP, 3 * sd)) { fell = true; break; }
        const R = reflFromH(H, st.bsc, st.pulseNs, pk);
        if (H >= need && smOk && fell && R !== null && R >= o.reflThreshold) {
          // leading edge: foot of the rise (threshold crossing), minus the model lag for
          // that fraction of the peak, so merged / two-stage rises are placed at their start
          const thrDb = Math.min(Math.max(3.5 * sd, 0.1 * H, 0.02), 0.5 * H);
          const fFoot = (Math.pow(10, thrDb / 5) - 1) / Math.max(1e-9, Math.pow(10, H / 5) - 1);
          let xk = k;
          for (let j = Math.max(regStart + 1, k - gL - 1); j <= p; j++) {
            const b1 = fitVal(fl, j), e1 = y[j] - b1;
            if (e1 >= thrDb) {
              const e0 = y[j - 1] - fitVal(fl, j - 1);
              xk = j - 1 + (e1 > e0 ? Math.max(0, Math.min(1, (thrDb - e0) / (e1 - e0))) : 1);
              break;
            }
          }
          xk -= footLag(Math.min(0.95, fFoot));
          if (xk < 0) xk = 0;
          let Rrep = R, shapeOk = true;
          if (!sat) {
            const fr = fitRefl(fl, xk, false, nextRise(p, 2 * (wS + settleAll) + 8));
            if (!fr) shapeOk = false; // the reflection template finds no reflection at all
            else if (isFinite(fr.refl)) {
              // the receiver's own reflection template must account for the bump: when it
              // explains far less than the peak height implies, the bump is the bend of the
              // line where overlapping loss transitions meet (long pulses), not a reflection
              if (R - fr.refl > 3.0) shapeOk = false;
              Rrep = fr.refl; if (Math.abs(fr.x - xk) < 0.3 * wS + 2) xk = Math.max(0, fr.x);
            }
          }
          if (o.debug) (out._rc || (out._rc = [])).push({ x: xk * dx + X0, H: H, R: Rrep, RH: R, sd: sd, ok: shapeOk });
          if (!shapeOk) { k++; continue; }
          const ovl = overloads(H, sat);
          if (ovl && !sat) markTail(p);
          const dz = findDzEnd(p, kN, Math.min(kN, p + dzMaxFor(H, ovl, base, ovl && !sat)), Math.min(kN - 1, dzMinFor(xk, H)));
          const ev = { k0: Math.max(0, Math.floor(xk)), kx: xk, p: p, endK: dz.j, type: 'reflective', H: H,
            refl: Rrep, saturated: sat, flags: sat ? ['saturated'] : [], base: base, dzMinK: dzMinFor(xk, H) };
          events.push(ev);
          if (dz.noisy) {
            // the trace goes into the noise behind this event. If backscatter came back after
            // the reflection (past its dead zone) before the drop, the drop is a separate end
            // (a crack just ahead of the break): keep the event and put the end at the drop.
            const jA = Math.min(kN - 1, dzMinFor(xk, H));
            const q = Math.max(3, Math.ceil(0.5 * wS));
            let endAfter = null;
            if (jA + q < kN) {
              const lref = linMeanDb(jA, jA + q);
              if (lref - floorDb >= o.endThreshold + 3 && lref < base + 0.5) {
                for (let j = jA + 1; j < Math.min(n, kN + m); j++) {
                  if (ysS[j] < lref - 1.505) {
                    const d0 = ysS[j - 1] - (lref - 1.505), d1 = ysS[j] - (lref - 1.505);
                    const xc = j - 1 + (d0 > 0 && d0 - d1 !== 0 ? d0 / (d0 - d1) : 1);
                    const xe = xc - 0.5 * wS - lagArea;
                    if (xe >= jA - 0.25 * wS) endAfter = xe;
                    break;
                  }
                }
              }
            }
            if (endAfter !== null) {
              ev.endK = Math.max(ev.k0 + 1, Math.min(jA, Math.floor(endAfter) - gL - 1));
              endEv = { k0: Math.floor(endAfter), kx: endAfter, endK: kN, type: 'end', refl: null, saturated: false, flags: [], nonrefl: true };
              events.push(endEv);
            } else endEv = ev;
            break;
          }
          // a big reflection the record cannot see past: the end of the fibre
          if (dz.edge && (sat || H >= o.endThreshold || linMeanDb(Math.max(0, n - Math.max(2, Math.ceil(0.25 * wS))), n) <= base - o.endThreshold)) { endEv = ev; break; }
          k = dz.j; regStart = dz.j;
          continue;
        }
      }
      k++;
    }

    // --- non-reflective detection within regions between reflective events
    const regions = [];
    for (let i = 0; i < events.length; i++) {
      const a = events[i].endK;
      const b = i + 1 < events.length ? events[i + 1].k0 - gL : kN;
      if (b - a > 6) regions.push([a, b]);
    }
    let PF = pf; // prefix sums the window helpers read (original or working copy)
    // A fit window is usable only if it looks like clean backscatter: residuals consistent
    // with the known dB noise at that level (plus a small misfit allowance), a plausible
    // fibre slope, and far enough above the noise.
    function gateFit(f) {
      if (!f || f.N < 8) return false;
      const lvl = fitVal(f, f.a + (f.N - 1) / 2);
      if (lvl < floorDb + 3) return false;
      const sd = Math.max(sigDbAt(lvl), 0.0008);
      if (f.v > CHI_MAX * (sd * sd + MISFIT_DB * MISFIT_DB)) return false;
      if (inSatTail(f.a, f.a + f.N, Math.min(fitVal(f, f.a), fitVal(f, f.a + f.N - 1)))) return false;
      const attKm = -f.slope / dx * 1000;
      const attSe = f.sxx > 0 ? sd / Math.sqrt(f.sxx) / dx * 1000 : 0;
      return attKm < MAX_ATT_DBKM + 3 * attSe && attKm > -1.0 - 3 * attSe;
    }
    function leftFit(e, a, len) { // window ending at e (exclusive), shrinks if contaminated
      let prevS = -1;
      for (let L = len; L >= minWin; L = Math.floor(L / 2)) {
        const s0 = Math.max(a, e - L);
        if (e - s0 < 8) return null;
        if (s0 === prevS) continue;
        prevS = s0;
        const f = fitWin(PF, s0, e);
        if (gateFit(f)) return f;
      }
      return null;
    }
    function rightFit(s0, b, len) {
      let prevE = -1;
      for (let L = len; L >= minWin; L = Math.floor(L / 2)) {
        const e = Math.min(b, s0 + L);
        if (e - s0 < 8) return null;
        if (e === prevE) continue;
        prevE = e;
        const f = fitWin(PF, s0, e);
        if (gateFit(f)) return f;
      }
      return null;
    }
    // extra receiver settling after a large drop: the LP transient must fall below 1 % of the new level
    function settleFor(stepDb) {
      if (!(stepDb > 0.3)) return 0;
      const ratio = Math.pow(10, stepDb / 5);
      return Math.max(0, Math.ceil(gTail(0.01 / Math.max(1e-9, ratio - 1)) - 2.5 * sgS));
    }
    const m2 = 3 * m, gap2 = wR + 5 * m;
    function stepAt(kk, a, b, scale) { // two-window step with gap (scale 1) or wide gap (scale 2)
      const mm = scale === 2 ? m2 : m;
      const gap = scale === 2 ? gap2 : wR;
      const fL = leftFit(kk - gL + 1, a, mm);
      if (!fL) return null;
      const yl = fitVal(fL, kk);
      let ra = kk + gap;
      let ex = 0;
      for (let it = 0; it < 2; it++) { // ungated probe of the post-event level -> settling
        const pa = Math.min(n - 1, ra + ex), pb = Math.min(n, pa + Math.max(4, Math.floor(mm / 3)));
        if (pb - pa < 2) break;
        ex = settleFor(yl - (PF.S[pb] - PF.S[pa]) / (pb - pa));
      }
      ra += ex;
      if (ra > b - 8) return null;
      let fR = rightFit(ra, b, mm);
      // a neighbour inside the attenuation dead zone spoils the right window: step past it
      // (the two are then measured as one event, as an OTDR does for unresolved events)
      if (!fR && scale !== 2) {
        const inc = Math.max(2, Math.floor(minWin / 2)), lim = ra + 2 * (wR + minWin);
        for (let r2 = ra + inc; !fR && r2 <= lim && r2 <= b - 8; r2 += inc) { fR = rightFit(r2, b, mm); if (fR) ra = r2; }
      }
      if (!fR) return null;
      const stp = yl - fitVal(fR, kk);
      const sL = Math.max(sigDbAt(fitVal(fL, fL.b - 1)), 0.0008), sR = Math.max(sigDbAt(fitVal(fR, fR.a)), 0.0008);
      const se = Math.sqrt(fitVarM(fL, kk, sL * sL) + fitVarM(fR, kk, sR * sR));
      return { step: stp, se: se, fL: fL, fR: fR, gap: ra - kk };
    }

    // non-reflective end (if no reflective end found): the LAST drop of at least endThreshold
    // below a clean backscatter line after which no backscatter is left: the trace behind it
    // is at the noise (linear mean within 2 dB of the RMS noise over ~50 pulse widths), still
    // falling, or cut off by the end of the record. A drop onto backscatter that is still
    // there (a splitter or a big bend into the near-noise band) is a loss event instead.
    let endK0 = null;
    const nearSteps = [];
    function linMeanDb(a, b) {
      let acc = 0;
      for (let j = a; j < b; j++) acc += Math.exp(0.4605170186 * y[j]);
      return 5 * Math.log10(Math.max(1e-30, acc / Math.max(1, b - a)));
    }
    // backscatter behind a big drop: a linear mean 2 dB over the RMS noise, sustained (also
    // at the end of the stretch) over max(4 W, fit window) up to 50 W, with a fibre-like slope.
    // Behind a PON splitter at a long pulse the legs end within a pulse width or two: no.
    function backscatterBehind(pa) {
      const L = Math.max(minWin, Math.ceil(4 * wS)), pb = Math.min(n, pa + Math.max(L, Math.min(Math.ceil(50 * wS), kN - pa)));
      if (pb - pa < L) return { ok: false, postDb: pb - pa >= 2 ? linMeanDb(pa, pb) : null };
      const postDb = linMeanDb(pa, pb), q = Math.max(2, Math.floor((pb - pa) / 3));
      if (postDb < floorDb + 2 || linMeanDb(pb - q, pb) < floorDb + 2) return { ok: false, postDb: postDb };
      const fp = fitWin(pf, pa, Math.min(pb, pa + Math.max(L, 32)));
      const sdp = Math.max(sigDbAt(postDb), 0.0008);
      const attKm = -fp.slope / dx * 1000, attSe = fp.sxx > 0 ? sdp / Math.sqrt(fp.sxx) / dx * 1000 : 0;
      return { ok: attKm < MAX_ATT_DBKM + 3 * attSe && attKm > -1.0 - 3 * attSe, postDb: postDb };
    }
    if (!endEv) {
      const reg = regions.length ? regions[regions.length - 1] : [front.endK, kN];
      const a = reg[0];
      let fLlast = null, kLast = -1;
      for (let kk = a + gL + 8; kk < Math.min(n - 1, kN); kk++) {
        let fL = null;
        if (kk - kLast > 2 || !fLlast) { fL = leftFit(kk - gL + 1, a, m); if (fL) { fLlast = fL; kLast = kk; } }
        fL = fLlast;
        if (!fL || kk - kLast > wR + m) continue;
        const level = fitVal(fL, kk);
        const probe = Math.min(n - 1, kk + Math.ceil(wS + 0.7 * settleAll + 2 * sgS) + 1);
        if (ysS[probe] > fitVal(fL, probe) - o.endThreshold) continue;
        const ratio = Math.pow(10, Math.max(0, level - floorDb) / 5);
        const fallLen = Math.ceil(wS + settleAll + gTail(0.01 / ratio)) + 2;
        // refine: -1.5 dB (50 % power) crossing of the smoothed trace against the left fit
        let xc = null;
        for (let j = Math.max(a + 1, kk - wR); j <= probe; j++) {
          const ref = fitVal(fL, j) - 1.505;
          if (ysS[j] < ref) {
            const r0 = fitVal(fL, j - 1) - 1.505;
            const d0 = ysS[j - 1] - r0, d1 = ysS[j] - ref;
            xc = j - 1 + (d0 > 0 && d0 - d1 !== 0 ? d0 / (d0 - d1) : 1);
            break;
          }
        }
        if (xc === null) xc = kk;
        let xe = xc - 0.5 * wS - lagArea;
        if (xe < a) xe = a;
        // what is left behind the drop?
        const pa = Math.min(n, Math.ceil(xe + fallLen));
        const bb = backscatterBehind(pa);
        const backscatter = bb.ok && level - bb.postDb >= o.endThreshold, postDb = bb.postDb;
        if (backscatter) {
          // loss onto weak backscatter: an event (the analysable limit is right behind it)
          if (postDb < floorDb + 4.5) nearSteps.push({ xe: xe, step: level - postDb, endK: pa, postDb: postDb });
        } else endK0 = xe; // keep the last one
        kk = Math.max(kk, pa); fLlast = null; kLast = -1;
      }
    }

    // clip regions at the end, and at the analysable limit
    let endKint = Math.min(kA, endEv ? endEv.k0 : (endK0 !== null ? Math.floor(endK0) : kN));
    for (let i = regions.length - 1; i >= 0; i--) {
      if (regions[i][0] >= endKint - gL) regions.splice(i, 1);
      else if (regions[i][1] > endKint - gL) regions[i][1] = endKint - gL;
    }

    function nms(arr, a, b, rad, scale, zt) {
      const found = [];
      for (let i = 0; i < arr.length; i++) {
        const c = arr[i];
        if (!c) continue;
        const mag = Math.abs(c.step);
        if (mag < 0.8 * o.spliceThreshold || mag < zt * c.se) continue;
        let isMax = true;
        for (let j = Math.max(0, i - rad); j <= Math.min(arr.length - 1, i + rad); j++) {
          if (j === i || !arr[j]) continue;
          if (Math.sign(arr[j].step) !== Math.sign(c.step)) continue;
          const mj = Math.abs(arr[j].step);
          if (mj > mag || (mj === mag && j < i)) { isMax = false; break; }
        }
        if (isMax) found.push({ k: c.k, step: c.step, se: c.se, a: a, b: b, scale: scale });
      }
      return found;
    }
    // large steps (splitters, big bends): two-window with receiver settling, cheap prefilter
    function scanBig(a, b) {
      const arr = [];
      const h2 = Math.floor(m / 2);
      for (let kk = a + gL + 8; kk < b - wR - 8; kk++) {
        const iL = Math.max(a, kk - gL - h2), iR = Math.min(b - 1, kk + wR + m);
        if (Math.abs(ysN[iL] - ysN[iR]) < 0.8) { arr.push(null); continue; }
        const s = stepAt(kk, a, b, 1);
        arr.push(s && Math.abs(s.step) >= 1.0 ? { k: kk, step: s.step, se: s.se } : null);
      }
      return nms(arr, a, b, Math.max(wR + gL + 2, Math.ceil(m / 2)), 1, o.z);
    }
    function scanWide(a, b) { // coarse stride, then local refinement of each candidate
      const stride = Math.max(1, Math.floor(m / 4));
      const arr = [];
      for (let kk = a + gL + 8; kk < b - gap2 - 8; kk += stride) {
        const s = stepAt(kk, a, b, 2);
        arr.push(s ? { k: kk, step: s.step, se: s.se } : null);
      }
      const coarse = nms(arr, a, b, Math.max(1, Math.ceil(gap2 / 2 / stride)), 2, zEff(b - a, m2));
      for (let i = 0; i < coarse.length; i++) {
        const c = coarse[i];
        let best = c;
        for (let kk = Math.max(a + gL + 8, c.k - stride); kk <= Math.min(b - gap2 - 9, c.k + stride); kk++) {
          const s = stepAt(kk, a, b, 2);
          if (s && Math.sign(s.step) === Math.sign(c.step) && Math.abs(s.step) > Math.abs(best.step)) best = { k: kk, step: s.step, se: s.se, a: a, b: b, scale: 2 };
        }
        coarse[i] = best;
      }
      return coarse;
    }
    // refine a two-window candidate (area method on linear power) into an event
    function eventFromTwoWindow(c) {
      const s = stepAt(c.k, c.a, c.b, c.scale);
      if (!s) return null;
      const j0 = c.k - gL, j1 = c.k + s.gap;
      let area = 0;
      const fr = [];
      for (let j = j0; j <= j1; j++) {
        const ll = Math.pow(10, fitVal(s.fL, j) / 5), lr = Math.pow(10, fitVal(s.fR, j) / 5);
        let f = (ll - Math.pow(10, (c.scale === 2 ? ywS[j] : ysS[j]) / 5)) / (ll - lr);
        if (f < -0.5) f = -0.5; if (f > 1.5) f = 1.5;
        fr.push(f);
        area += 1 - f;
      }
      let xe, flags = [], extLen = 0;
      if (c.scale === 2) { // extended event (crush, stressed section): start from the 10 % / 90 % points
        let i10 = -1, i90 = -1, acc = 0;
        for (let q = 0; q < fr.length; q++) {
          acc = 0.7 * acc + 0.3 * fr[q];
          if (i10 < 0 && acc >= 0.1) i10 = q;
          if (i90 < 0 && acc >= 0.9) { i90 = q; break; }
        }
        if (i10 < 0) i10 = 0;
        if (i90 < 0) i90 = fr.length - 1;
        xe = j0 + i10 - (i90 - i10) * 0.125 - lagArea;
        extLen = Math.max(0, ((i90 - i10) * 1.25 - wS)) * dx;
        flags.push('extended');
      } else {
        xe = j0 - 0.5 + area - 0.5 * wS - lagArea;
      }
      if (xe < c.a) xe = c.a;
      if (xe > c.b) xe = c.b;
      return { k0: Math.floor(xe), kx: xe, endK: Math.min(c.b, Math.ceil(c.k + s.gap)), type: c.step > 0 ? 'nonreflective' : 'gain',
        refl: null, saturated: false, flags: flags, step: c.step, lengthM: extLen || undefined, gapEnd: c.k + s.gap };
    }

    // matched-model (GLRT) detector with successive cancellation:
    //   y = a + b t + c h(t - z), h = this receiver's own step response,
    // strongest event first, its modelled response removed from a working copy, repeat.
    const cH = new Float64Array(hLen + 1), cHH = new Float64Array(hLen + 1), cTH = new Float64Array(hLen + 1);
    for (let j = 0; j < hLen; j++) {
      const hv = hArr[j], t = j - hPre;
      cH[j + 1] = cH[j] + hv; cHH[j + 1] = cHH[j] + hv * hv; cTH[j + 1] = cTH[j] + t * hv;
    }
    const L2min = Math.ceil(wS + 1.5 * tauS + 2 * sgS) + 6;
    const L1min = Math.max(hPre + 2, minWin);
    const L1opt = [Math.max(m, L1min), Math.max(Math.floor(m / 2), L1min), L1min];
    const L2opt = [L2min + m, L2min + Math.floor(m / 2), L2min];
    const yw = pooled('yw', n);
    for (let k = 0; k < n; k++) yw[k] = y[k];
    const pw = Prefix(yw, 'pw');
    function rebuild(from, to) {
      const S = pw.S, SK = pw.SK, SS = pw.SS;
      const e = to === undefined ? n : Math.min(n, to);
      for (let k = Math.max(0, from); k < e; k++) { const v = yw[k]; S[k + 1] = S[k] + v; SK[k + 1] = SK[k] + k * v; SS[k + 1] = SS[k] + v * v; }
    }
    const gLv = pooled('gLv', n), gSE = pooled('gSE', n), gLam = pooled('gLam', n);
    const gOK = pooled('gOK', n, Uint8Array), taken = pooled('taken', n, Uint8Array);
    gOK.fill(0); taken.fill(0);
    const tp = new Float64Array(hLen + 1);
    let slopePrior = 0;
    const SIG_B = 0.1e-3 * dx; // slope prior width: 0.1 dB/km, per sample
    function regionSlope(a, b) { // robust (median) fibre slope per sample over clean windows
      const Lw = Math.max(minWin, m);
      const sl = [];
      for (let s0 = a; s0 + Lw <= b; s0 += Math.max(1, Math.floor(Lw / 2))) {
        const f = fitWin(pw, s0, s0 + Lw);
        if (gateFit(f)) sl.push(f.slope);
      }
      if (!sl.length) { const f = fitWin(pw, a, b); return f && f.N > 2 ? f.slope : 0; }
      sl.sort(function (u, v) { return u - v; });
      return sl[Math.floor(sl.length / 2)];
    }
    let preZ = 3;
    function glrtAt(z, a, b) {
      gOK[z] = 0;
      if (z - L1min < a || z + L2min > b) return;
      const S = pw.S, SK = pw.SK, SS = pw.SS;
      // O(1) pre-test: slope-corrected difference of window means; positions with no
      // evidence of a step skip the full model fit (conservative: 0.4 of the thresholds)
      {
        const mL = Math.min(m, z - a), r0 = z + Math.ceil(wS + 2 * tauS + 2 * sgS), mR = Math.min(m, b - r0);
        if (mL >= 4 && mR >= 4) {
          const muL = (S[z] - S[z - mL]) / mL, muR = (S[r0 + mR] - S[r0]) / mR;
          const dist = (r0 + (mR - 1) / 2) - (z - (mL + 1) / 2);
          const d = muL - muR + slopePrior * dist;
          const sd = Math.max(sigDbAt(0.5 * (muL + muR)), 0.0008);
          const se = Math.sqrt((sd * sd + MISFIT_DB * MISFIT_DB) * (1 / mL + 1 / mR));
          if (Math.abs(d) < Math.max(0.4 * 0.8 * o.spliceThreshold, 0.4 * preZ * se)) return;
        }
      }
      tp[0] = 0;
      const jEnd = Math.min(hLen, b - z + hPre);
      for (let j = 0; j < jEnd; j++) tp[j + 1] = tp[j] + hArr[j] * yw[z + j - hPre];
      for (let u = 0; u < 3; u++) {
        const L1 = Math.min(L1opt[u], z - a);
        if (L1 < L1min) continue;
        for (let v = 0; v < 3; v++) {
          const L2 = Math.min(L2opt[v], b - z);
          if (L2 < L2min) continue;
          const i0 = z - L1, i1 = z + L2;
          const N = L1 + L2;
          const St = (L2 * (L2 - 1) - L1 * (L1 + 1)) / 2;
          const Stt = (L1 * (L1 + 1) * (2 * L1 + 1) + (L2 - 1) * L2 * (2 * L2 - 1)) / 6;
          const jMax = Math.min(hLen, L2 + hPre);
          let Sh = cH[jMax], Shh = cHH[jMax], Sth = cTH[jMax];
          let Shy = tp[Math.min(jMax, jEnd)];
          if (L2 > hT) { const cnt = L2 - hT; Sh += cnt; Shh += cnt; Sth += (L2 * (L2 - 1) - hT * (hT - 1)) / 2; Shy += S[i1] - S[z + hT]; }
          const Sy = S[i1] - S[i0];
          const lvl0 = Sy / N;
          if (lvl0 < floorDb + 3) return;
          const Sty = (SK[i1] - SK[i0]) - z * Sy;
          const Syy = SS[i1] - SS[i0];
          const sd0 = Math.max(sigDbAt(lvl0), 0.0008);
          const vv = sd0 * sd0 + MISFIT_DB * MISFIT_DB;
          const rk = vv / (SIG_B * SIG_B);
          const StyR = Sty + rk * slopePrior;
          const m11 = N, m12 = St, m13 = Sh, m22 = Stt + rk, m23 = Sth, m33 = Shh;
          const c11 = m22 * m33 - m23 * m23, c12 = m13 * m23 - m12 * m33, c13 = m12 * m23 - m13 * m22;
          const det = m11 * c11 + m12 * c12 + m13 * c13;
          if (!(Math.abs(det) > 1e-12)) continue;
          const c22 = m11 * m33 - m13 * m13, c23 = m12 * m13 - m11 * m23, c33 = m11 * m22 - m12 * m12;
          const ba = (c11 * Sy + c12 * StyR + c13 * Shy) / det;
          const bb = (c12 * Sy + c22 * StyR + c23 * Shy) / det;
          const bc = (c13 * Sy + c23 * StyR + c33 * Shy) / det;
          const rss = Syy - 2 * (ba * Sy + bb * Sty + bc * Shy) +
            (ba * ba * N + 2 * ba * bb * St + 2 * ba * bc * Sh + bb * bb * Stt + 2 * bb * bc * Sth + bc * bc * Shh);
          if (rss / Math.max(1, N - 3) > CHI_MAX * vv) continue;
          const attKm = -bb / dx * 1000;
          const attSe = sd0 / Math.sqrt(Math.max(1e-9, Stt - St * St / N)) / dx * 1000;
          if (!(attKm < MAX_ATT_DBKM + 3 * attSe && attKm > -1.0 - 3 * attSe)) continue;
          const varC = Math.max(vv * c33 / det, 1e-14);
          gLv[z] = -bc; gSE[z] = Math.sqrt(varC); gLam[z] = bc * bc / varC; gOK[z] = 1;
          return;
        }
      }
    }
    function zEff(len, win) { // look-elsewhere: ~0.2 expected false events per search region
      const nInd = Math.max(1, len / Math.max(8, win));
      return Math.max(o.z, Math.sqrt(2 * Math.log(nInd / 0.2)));
    }
    function glrtRegion(a, b, out) {
      slopePrior = 0;
      if (b - a < L1min + L2min + 2) return;
      slopePrior = regionSlope(a, b);
      preZ = zEff(b - a, (L1opt[0] + L2opt[0]) / 2);
      for (let z = a; z < b; z++) { glrtAt(z, a, b); taken[z] = 0; }
      const r0 = Math.max(1, Math.ceil(wS + 3 * tauS + 2 * sgS) + Math.floor(L1min / 2));
      const zt = zEff(b - a, (L1opt[0] + L2opt[0]) / 2), thr = 0.8 * o.spliceThreshold;
      preZ = zt;
      for (let it = 0; it < 400; it++) {
        let best = -1, bestLam = 0;
        for (let z = a; z < b; z++) {
          if (!gOK[z] || taken[z]) continue;
          const L = gLv[z], mag = L < 0 ? -L : L;
          if (mag < thr || mag < zt * gSE[z]) continue;
          if (gLam[z] > bestLam) { bestLam = gLam[z]; best = z; }
        }
        if (best < 0) break;
        let off = 0;
        if (best > a && best + 1 < b && gOK[best - 1] && gOK[best + 1]) {
          const lm = gLam[best - 1], lp = gLam[best + 1], lc = gLam[best];
          const den = lm - 2 * lc + lp;
          if (den < 0) off = Math.max(-0.5, Math.min(0.5, 0.5 * (lm - lp) / den));
        }
        const L = gLv[best];
        out.push({ k: best, kx: best + off, step: L, se: gSE[best], a: a, b: b, scale: 0 });
        // cancel the modelled response from the working copy
        const i0 = Math.max(0, best - hPre);
        for (let i = i0; i < b; i++) {
          const j = i - best + hPre;
          yw[i] += L * (j < hLen ? hArr[j] : 1);
        }
        rebuild(i0, b + 1);
        for (let z = Math.max(a, best - r0); z <= Math.min(b - 1, best + r0); z++) taken[z] = 1;
        const zA = Math.max(a, best - hPre - L2opt[0] - 2), zB = Math.min(b, best + hT + L1opt[0] + 2);
        for (let z = zA; z < zB; z++) if (!taken[z]) glrtAt(z, a, b);
      }
    }

    // joint refinement (Gauss-Seidel): each event re-fitted with all other events' modelled
    // responses removed, using explicit local sums on y + sum_j L_j H(i - z_j)
    function Hat(t) { const j = t + hPre; return j < 0 ? 0 : (j < hLen ? hArr[j] : 1); }
    function localFit(z, a, b, list, self, bOnly) {
      const L1 = Math.min(L1opt[0], z - a), L2 = Math.min(L2opt[0], b - z);
      if (L1 < L1min || L2 < L2min) return null;
      const i0 = z - L1, i1 = z + L2;
      let N = 0, St = 0, Stt = 0, Sh = 0, Shh = 0, Sth = 0, Sy = 0, Sty = 0, Shy = 0, Syy = 0;
      for (let i = i0; i < i1; i++) {
        let v = y[i];
        for (let q = 0; q < list.length; q++) {
          const e = list[q];
          if (e === self) continue;
          const t = i - e.k;
          if (t < -hPre) continue;
          v += e.step * Hat(t);
        }
        const t = i - z, hv = Hat(t);
        N++; St += t; Stt += t * t; Sh += hv; Shh += hv * hv; Sth += t * hv;
        Sy += v; Sty += t * v; Shy += hv * v; Syy += v * v;
      }
      const lvl0 = Sy / N;
      const sd0 = Math.max(sigDbAt(lvl0), 0.0008);
      const vv = sd0 * sd0 + MISFIT_DB * MISFIT_DB;
      const rk = vv / (SIG_B * SIG_B);
      const StyR = Sty + rk * slopePrior;
      const m11 = N, m12 = St, m13 = Sh, m22 = Stt + rk, m23 = Sth, m33 = Shh;
      const c11 = m22 * m33 - m23 * m23, c12 = m13 * m23 - m12 * m33, c13 = m12 * m23 - m13 * m22;
      const det = m11 * c11 + m12 * c12 + m13 * c13;
      if (!(Math.abs(det) > 1e-12)) return null;
      const c22 = m11 * m33 - m13 * m13, c23 = m12 * m13 - m11 * m23, c33 = m11 * m22 - m12 * m12;
      const bc = (c13 * Sy + c23 * StyR + c33 * Shy) / det;
      const varC = Math.max(vv * c33 / det, 1e-14);
      return { L: -bc, se: Math.sqrt(varC), lam: bc * bc / varC };
    }
    function refineRegion(list, a, b) {
      if (!list.length) return;
      list.sort(function (u, v) { return u.k - v.k; });
      for (let pass = 0; pass < 4; pass++) {
        for (let q = 0; q < list.length; q++) {
          const e = list[q];
          let best = null, bz = e.k;
          for (let dz = -2; dz <= 2; dz++) {
            const z = e.k + dz;
            if (z < a || z >= b) continue;
            const r = localFit(z, a, b, list, e);
            if (!r) continue;
            if (!best || r.lam > best.lam) { best = r; bz = z; }
          }
          if (!best) continue;
          e.k = bz; e.step = best.L; e.se = best.se;
          let off = 0; // parabola through the statistic around the chosen z
          const lmm = localFit(bz - 1, a, b, list, e), lpp = localFit(bz + 1, a, b, list, e);
          if (lmm && lpp) {
            const den = lmm.lam - 2 * best.lam + lpp.lam;
            if (den < 0) off = Math.max(-0.5, Math.min(0.5, 0.5 * (lmm.lam - lpp.lam) / den));
          }
          e.kx = bz + off;
        }
      }
    }
    function rebuildWorking(list) {
      for (let k = 0; k < n; k++) yw[k] = y[k];
      for (let q = 0; q < list.length; q++) {
        const e = list[q];
        const i0 = Math.max(0, e.k - hPre);
        for (let i = i0; i < n; i++) { const j = i - e.k + hPre; yw[i] += e.step * (j < hLen ? hArr[j] : 1); }
      }
      rebuild(0);
    }

    // distributed high-attenuation sections (crush, stress): runs of local slope far steeper
    // than any fibre and longer than a point event's footprint become one 'extended' event,
    // carved out before the point-event scan so they are not chopped into steps and gains
    {
      const Ls = Math.max(minWin, Math.ceil(2 * wS), 48), half = Ls >> 1;
      const Nw = 2 * half, St = Nw * (Nw - 1) / 2, Stt = (Nw - 1) * Nw * (2 * Nw - 1) / 6, den = Nw * Stt - St * St;
      const sxx = Stt - St * St / Nw;
      const next = [];
      for (let r = 0; r < regions.length; r++) {
        const a = regions[r][0], b = regions[r][1];
        const runs = [];
        let r0 = -1;
        for (let k = a + half; k <= b - half; k++) {
          let flag = false;
          if (k < b - half) {
            const i0 = k - half, i1 = k + half;
            const Sy = pf.S[i1] - pf.S[i0], Sty = (pf.SK[i1] - pf.SK[i0]) - i0 * Sy;
            const beta = (Nw * Sty - St * Sy) / den;
            const lvl = Sy / Nw;
            if (lvl >= floorDb + 4) {
              const sd = Math.max(sigDbAt(lvl), 0.0008);
              const attKm = -beta / dx * 1000, se = Math.sqrt(sd * sd + MISFIT_DB * MISFIT_DB) / Math.sqrt(sxx) / dx * 1000;
              flag = attKm > Math.max(3.5, MAX_ATT_DBKM + 4 * se);
            }
          }
          if (flag && r0 < 0) r0 = k;
          if (!flag && r0 >= 0) {
            // noise can break a marginal run: merge with the previous one across short gaps
            if (runs.length && r0 - runs[runs.length - 1][1] <= half) runs[runs.length - 1][1] = k;
            else runs.push([r0, k]);
            r0 = -1;
          }
        }
        let cur = a;
        for (let q = 0; q < runs.length; q++) {
          const ra = runs[q][0], rb = runs[q][1];
          const sEst = ra + half, eEst = rb - half;
          const fL = leftFit(Math.max(a + 8, sEst - half), a, m);
          if (!fL) continue;
          // settle-aware footprint of a point step of this size: a longer run is a section
          const pa = Math.min(b - 4, rb + wR), pb = Math.min(b, pa + m);
          const lossEst = pb - pa >= 4 ? fitVal(fL, pa) - (pf.S[pb] - pf.S[pa]) / (pb - pa) : 0;
          if (rb - ra < Ls + wS + settleFor(lossEst) + 3 * tauS + Math.max(2 * wS, 8)) continue;
          const fR = rightFit(Math.min(b - 8, eEst + half + wR + settleFor(lossEst)), b, m);
          if (!fR) continue;
          const loss = fitVal(fL, eEst) - fitVal(fR, eEst);
          if (!(loss >= o.spliceThreshold)) continue;
          // start / end: intersections of the section's own line with the lines before and after
          // (the knees sit W/2 plus the receiver lag after the true positions)
          const cross = function (f1, f2, dflt) {
            const d = f1.slope - f2.slope;
            if (!(Math.abs(d) > 1e-12)) return dflt;
            return ((f2.c - f2.slope * f2.a) - (f1.c - f1.slope * f1.a)) / d;
          };
          let js = sEst, je = eEst;
          const ia = Math.ceil(sEst + 0.5 * half), ib = Math.floor(eEst - 0.5 * half);
          if (ib - ia >= 8) {
            const fS = fitWin(pf, ia, ib);
            js = cross(fL, fS, sEst); je = cross(fS, fR, eEst);
            if (!(js > sEst - Ls && js < eEst)) js = sEst;
            if (!(je > js && je < eEst + Ls)) je = eEst;
          }
          const xs = Math.max(a, js - 0.5 * wS - lagArea), xe = Math.max(xs, je - 0.5 * wS - lagArea);
          const endK = Math.min(b, Math.ceil(je + 0.5 * wS + 3 * tauS + 2 * sgS + settleFor(loss)) + 2);
          events.push({ k0: Math.floor(xs), kx: xs, endK: endK, type: 'nonreflective', refl: null, saturated: false,
            flags: ['extended'], step: loss, lengthM: (xe - xs) * dx });
          if (Math.floor(xs) - gL - cur > 6) next.push([cur, Math.floor(xs) - gL]);
          cur = Math.max(cur, endK);
        }
        if (b - cur > 6) next.push([cur, b]);
      }
      regions.length = 0;
      for (let i = 0; i < next.length; i++) regions.push(next[i]);
    }
    const cands = [];
    const tm = { glrt: 0, big: 0, wide: 0 };
    const bigEvents = [];
    const subRegions = [];
    for (let r = 0; r < regions.length; r++) {
      const a = regions[r][0], b = regions[r][1];
      let t0 = Date.now();
      const big = scanBig(a, b);
      let cur = a;
      for (let i = 0; i < big.length; i++) {
        const ev = eventFromTwoWindow(big[i]);
        if (!ev) continue;
        if (ev.kx < cur - gL) continue; // inside the previous big event's footprint (same step)
        bigEvents.push(ev);
        if (ev.k0 - gL - cur > 6) subRegions.push([cur, ev.k0 - gL]);
        cur = Math.max(cur, Math.ceil(ev.gapEnd));
      }
      if (b - cur > 6) subRegions.push([cur, b]);
      tm.big += Date.now() - t0;
    }
    for (let i = 0; i < bigEvents.length; i++) events.push(bigEvents[i]);
    const gl = [];
    {
      const t0 = Date.now();
      for (let r = 0; r < subRegions.length; r++) {
        const loc = [];
        glrtRegion(subRegions[r][0], subRegions[r][1], loc);
        refineRegion(loc, subRegions[r][0], subRegions[r][1]);
        for (let i = 0; i < loc.length; i++) if (Math.abs(loc[i].step) >= 0.5 * o.spliceThreshold) gl.push(loc[i]);
      }
      rebuildWorking(gl);
      tm.glrt += Date.now() - t0;
    }
    for (let i = 0; i < gl.length; i++) {
      const c = gl[i];
      cands.push(c);
      const endK = Math.min(c.b, Math.ceil(c.kx + wS + settleAll + 2.5 * sgS + settleFor(c.step)) + 1);
      events.push({ k0: Math.floor(c.kx), kx: c.kx, kz: c.k, endK: endK, type: c.step > 0 ? 'nonreflective' : 'gain',
        refl: null, saturated: false, flags: [], step: c.step, se: c.se, glrt: true });
    }
    // extended events (crush / stressed sections) on the working copy, away from found events
    const ywS = movingAvg(yw, Math.max(0, Math.round(wS / 4)), 'ywS');
    {
      const t0 = Date.now();
      PF = pw;
      for (let r = 0; r < subRegions.length; r++) {
        const a = subRegions[r][0], b = subRegions[r][1];
        if (b - a < 2 * m2 + gap2 + 20) continue;
        const c2 = scanWide(a, b);
        for (let i = 0; i < c2.length; i++) {
          const c = c2[i];
          if (Math.abs(c.step) < o.spliceThreshold || c.step < 0) continue; // no distributed gains
          let near = false;
          for (let j = 0; j < gl.length; j++) if (gl[j].k > c.k - gL - m && gl[j].k < c.k + gap2 + m) { near = true; break; }
          if (near) continue;
          const ev = eventFromTwoWindow(c);
          if (ev) { events.push(ev); cands.push(c); }
        }
      }
      PF = pf;
      tm.wide += Date.now() - t0;
    }

    // losses onto weak backscatter right at the analysable limit (splitter into a PON)
    for (let i = 0; i < nearSteps.length; i++) {
      const q = nearSteps[i];
      if (endK0 !== null && q.xe >= endK0) continue;
      let dup = false;
      for (let j = 0; j < events.length; j++) if (Math.abs(events[j].kx - q.xe) < Math.max(wR, q.endK - q.xe)) { dup = true; break; }
      if (dup) continue;
      events.push({ k0: Math.floor(q.xe), kx: q.xe, endK: Math.min(n, q.endK), type: 'nonreflective', refl: null, saturated: false,
        flags: ['near-noise'], step: q.step, nearNoise: true, postDb: q.postDb });
    }
    // the fibre ends inside the front's dead zone (pulse as long as the fibre): locate the
    // end on the trailing edge. Non-reflective: area under the normalised fall (linear
    // power), so the W ramp and the receiver lag are removed exactly. Reflective (the edge
    // sits above the backscatter level): the reflection's own trailing half-power point.
    if (endEv === front || (!endEv && endK0 === null && events.length === 1)) {
      // (the front reflection must not dominate: then the fibre ends inside its dead zone)
      const frontDominant = H0 > 1.0;
      let j0 = -1, mx = -1e9;
      for (let j = frontDominant ? Math.min(kN - 1, p0 + wP) : 1; j < kN; j++) if (ysS[j] > mx) { mx = ysS[j]; j0 = j; }
      // the fall must be complete (noise reached) or clearly under way at the record's edge
      let tailOk = kN < n;
      if (!tailOk && j0 >= 0) { const q = Math.max(2, Math.ceil(0.25 * wS)); tailOk = linMeanDb(n - q, n) <= mx - Math.max(6, o.endThreshold + 3); }
      if (j0 > 0 && tailOk && !frontDominant && mx - floorDb >= o.endThreshold + 3) {
        let xe;
        const refl = mx > res.bsLevelDb + 1.0 || mx >= SATD - 0.5;
        const decS = atLambda(FIBER_TYPES.G652D.att, st.lambda) * dx / 1000; // nominal fibre decay per sample (display dB)
        if (mx < SATD - 0.5) {
          // area under the fall normalised to the peak (with the fibre's own decay removed);
          // the backscatter part of the peak ends W/2 early, a reflection part a full W
          const Ppk = Math.exp(0.4605170186 * mx);
          let area = 0;
          for (let j = j0; j < Math.min(n, kN + m); j++) area += Math.max(0, Math.min(1.5, Math.exp(0.4605170186 * (y[j] + decS * (j - j0))) / Ppk));
          const Pbs = Math.min(Ppk, Math.exp(0.4605170186 * (res.bsLevelDb - decS * j0)));
          xe = j0 - 0.5 + area - (Pbs * 0.5 * wS + (Ppk - Pbs) * wS) / Ppk - lagArea;
        } else {
          let jr = j0;
          while (jr + 1 < kN && y[jr + 1] >= SATD - 0.5) jr++;
          xe = jr - wS - lagArea;
        }
        if (xe > 1) {
          front.endK = Math.min(front.endK, Math.max(1, Math.floor(xe) - 1));
          endEv = { k0: Math.floor(xe), kx: xe, p: j0, endK: kN, type: refl ? 'reflective' : 'end', refl: refl ? reflFromH(mx - res.bsLevelDb, st.bsc, st.pulseNs, pk) : null,
            saturated: mx >= SATD - 0.5, flags: ['in-dead-zone'], H: mx - res.bsLevelDb, nonrefl: !refl };
          events.push(endEv);
        }
      }
    }

    // end event
    let noEnd = false;
    if (endEv) {
      endEv.isEnd = true;
    } else if (endK0 !== null) {
      // 'near-noise': the trace continues just above the floor (end of analysis, not necessarily the fibre end)
      const nf = kN - endK0 > 2 * m + wR + wS ? ['near-noise'] : [];
      events.push({ k0: Math.floor(endK0), kx: endK0, endK: kN, type: 'end', refl: null, saturated: false, flags: nf, isEnd: true, nonrefl: true });
    } else if (kN < n) {
      // the trace fades into the noise without a clean drop: end of analysis at the noise
      events.push({ k0: kN, kx: kN, endK: n, type: 'end', refl: null, saturated: false,
        flags: ['in-noise'], isEnd: true, nonrefl: true });
    } else {
      // backscatter all the way to the edge of the record: the fibre runs past the range
      noEnd = true;
      out.warnings.push('End not found within range');
    }
    events.sort(function (a, b) { return a.kx - b.kx; });
    // drop anything after the end
    let iEnd = events.findIndex(function (e) { return e.isEnd; });
    if (iEnd >= 0) events.length = iEnd + 1;

    // --- loss measurement: LSA sections between events, on the working copy in which the
    // matched-model events are cancelled (so a section is not biased by a detected neighbour's
    // ramp). By linearity: loss = model L + residual LSA step of the cancelled trace.
    function cancelledUpTo(k, inclusive, evs) {
      let sum = 0;
      for (let i = 0; i < evs.length; i++) { const e = evs[i]; if (e.glrt && (inclusive ? e.kx <= k : e.kx < k)) sum += e.step; }
      return sum;
    }
    // local section fit next to an event: the whole span between the neighbours when it is
    // clean backscatter, otherwise halved towards the event until it is (an undetected or
    // unresolved event inside a long span must not tilt the line). In the near-noise band the
    // gate cannot pass and the whole span (best averaging) is used.
    function sectionFit(a, b, anchorRight) {
      if (b - a < 4) return null;
      const f = fitWin(pw, a, b);
      if (gateFit(f)) return f;
      const lvl = fitVal(f, f.a + (f.N - 1) / 2);
      let best = null;
      for (let L = Math.floor((b - a) / 2); L >= minWin; L = Math.floor(L / 2)) {
        const g = anchorRight ? fitWin(pw, b - L, b) : fitWin(pw, a, a + L);
        best = g;
        if (gateFit(g)) return g;
      }
      if (lvl < floorDb + 8 || !best) return f;
      return best;
    }
    function measureAll(evs) {
      for (let i = 0; i < evs.length; i++) {
        const ev = evs[i];
        // hard (non-cancelled) neighbours bound the extended windows
        let hardL = 0, hardR = kN;
        for (let j = i - 1; j >= 0; j--) if (!evs[j].glrt) { hardL = evs[j].endK; break; }
        for (let j = i + 1; j < evs.length; j++) if (!evs[j].glrt) { hardR = evs[j].k0 - gL + 1; break; }
        const lb = ev.k0 - gL + 1;
        // (never inside a reflection's own tail: a following event can cut its dead zone short)
        const tailEnd = function (e) { return e.dzMinK !== undefined ? Math.max(e.endK, Math.ceil(e.dzMinK) - 1) : e.endK; };
        let la = i > 0 ? tailEnd(evs[i - 1]) : 0;
        if (lb - la < 4) la = Math.max(i > 0 ? tailEnd(evs[i - 1]) : 0, hardL, lb - minWin);
        ev.fL = sectionFit(la, lb, true);
        if (ev.isEnd) { ev.fR = null; continue; }
        const ra = tailEnd(ev);
        let rb = i + 1 < evs.length ? evs[i + 1].k0 - gL + 1 : kN;
        const rb0 = rb;
        if (rb - ra < 4) rb = Math.min(hardR, ra + minWin);
        ev.fR = sectionFit(ra, rb, false);
        if (!ev.fR && ev.fL && rb0 - ra >= 1 && rb0 <= n && (ev.dzMinK === undefined || ra >= ev.dzMinK - 1)) {
          // a sliver of backscatter between this event and the next (e.g. a crack a few metres
          // ahead of the break): its mean level, on the fibre slope from the left
          const Nq = rb0 - ra, mu = (pw.S[rb0] - pw.S[ra]) / Nq;
          ev.fR = { a: ra, b: rb0, N: Nq, slope: ev.fL.slope, c: mu - ev.fL.slope * (Nq - 1) / 2, v: 0, sxx: 0 };
        }
      }
      for (let i = 0; i < evs.length; i++) {
        const ev = evs[i];
        if (i === 0) { ev.loss = ev.isEnd ? null : 0; continue; }
        const fL = ev.fL || (evs[i - 1].fR);
        if (ev.isEnd) {
          const lvl = (fL ? fitVal(fL, ev.kx) : yw[Math.max(0, ev.k0 - 1)]) - cancelledUpTo(ev.kx, false, evs);
          ev.levelBefore = lvl;
          ev.loss = null; // an end has no loss (real OTDRs show 'end'); kept out of cumLoss
          continue;
        }
        const fR = ev.fR || (i + 1 < evs.length ? evs[i + 1].fL : null);
        const short = !ev.fL || !ev.fR || ev.fL.N < minWin || ev.fR.N < minWin;
        if (short && ev.glrt) { // sections too short for LSA: jointly refined matched-model amplitude
          ev.loss = ev.step;
          ev.levelAfter = fR ? fitVal(fR, ev.kx) - cancelledUpTo(ev.kx, true, evs) : undefined;
          if (ev.flags.indexOf('short-section') < 0) ev.flags.push('short-section');
          continue;
        }
        if (!fL || !fR) {
          ev.loss = ev.glrt ? ev.step : 0;
          if (ev.flags.indexOf('close-events') < 0) ev.flags.push('close-events');
          continue;
        }
        ev.loss = fitVal(fL, ev.kx) - fitVal(fR, ev.kx) + (ev.glrt ? ev.step : 0);
        ev.levelAfter = fitVal(fR, ev.kx) - cancelledUpTo(ev.kx, true, evs);
        if (ev.nearNoise) { // a dB fit of near-noise data reads low (log of noise): use the linear mean
          ev.levelAfter = ev.postDb - cancelledUpTo(ev.kx, true, evs);
          ev.loss = fitVal(fL, ev.kx) - ev.postDb;
        }
        if (short && ev.flags.indexOf('short-section') < 0) ev.flags.push('short-section');
      }
    }
    function restore(ev) { // put a pruned matched-model event back into the working copy
      const i0 = Math.max(0, ev.kz - hPre);
      for (let i = i0; i < n; i++) { const j = i - ev.kz + hPre; yw[i] -= ev.step * (j < hLen ? hArr[j] : 1); }
      rebuild(i0);
    }
    measureAll(events);
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (let i = events.length - 1; i >= 1; i--) {
        const ev = events[i];
        if (ev.isEnd || ev.type === 'reflective') continue;
        let drop = Math.abs(ev.loss) < o.spliceThreshold;
        if (!drop && ev.loss < 0) {
          // a gainer is a small backscatter-coefficient step on clean, high-SNR backscatter
          const lvl = ev.levelAfter !== undefined ? ev.levelAfter : y[Math.min(n - 1, ev.endK)];
          const sig = ev.se ? Math.abs(ev.step) / ev.se : 99;
          if (ev.loss < -2.0 || lvl - floorDb < 8 || sig < 6 || ev.flags.indexOf('extended') >= 0) drop = true;
          // ... measured on its own clean sections, and a lone step: next to another event
          // (inside its attenuation dead zone plus a fit window) an apparent gain is the misfit
          // of an unresolved pair, e.g. a weak reflection seen as a step up and a step down
          if (ev.flags.indexOf('short-section') >= 0 || ev.flags.indexOf('close-events') >= 0) drop = true;
          // the matched model must see a step up too (not a small loss the section lines tilt into a gain)
          if (ev.glrt && !(ev.step < 0)) drop = true;
          const iso = wS + settleAll + 2 * sgS + Math.max(wR, minWin);
          const pv = events[i - 1], nx = events[i + 1];
          if ((pv && ev.kx - pv.endK < iso) || (nx && nx.k0 - ev.endK < iso)) drop = true;
        }
        if (drop) {
          if (ev.glrt) restore(ev);
          events.splice(i, 1); changed = true;
        } else ev.type = ev.loss > 0 ? 'nonreflective' : 'gain';
      }
      if (!changed) break;
      measureAll(events);
    }

    // --- classify, sections, cumulative
    const first = events.length > 1 ? (events[0].fR || events[1].fL) : events[0].fR;
    const y0 = first ? fitVal(first, 0) - cancelledUpTo(0, true, events) : res.bsLevelDb;
    // front reflectance from its peak over the extrapolated start level
    front.H = peakVal(front.p) - y0;
    front.refl = reflFromH(front.H, st.bsc, st.pulseNs, pk);
    if (!front.saturated && first && st.frontRefl !== null) {
      // baseline for the front: a clean line on the full-resolution trace past the entry ramp
      const next = events.length > 1 ? events[1] : null;
      const lim = next ? Math.floor(((next.k0 - gL) * dx + X0) / dT) : Math.floor(((kN - 1) * dx + X0) / dT);
      const s0 = Math.max(Math.ceil((front.endK * dx + X0) / dT), Math.ceil(2 * wST + RX.nBox * tauST + 5 * sgST));
      const s1 = Math.min(lim, s0 + Math.max(Math.ceil(4 * wST), 64));
      let fb = null;
      if (s1 - s0 >= 8) {
        const lf = lineFit(yT, s0, s1);
        // express in analysis-sample coordinates for fitRefl
        if (lf) fb = { a: (s0 * dT - X0) / dx, slope: lf.slope * dx / dT, c: lf.c };
      }
      const fr = fitRefl(fb || first, 0, true);
      if (fr && isFinite(fr.refl)) front.refl = fr.refl;
    }
    // section attenuation: reported only when the section is long enough for a slope
    // (10 pulse widths and 30 samples) and its fit is clean, fibre-like backscatter;
    // otherwise null (a dB/km figure from a sliver between events is noise, not a fibre)
    const sections = [];
    const minSecM = Math.max(10 * W, 30 * dx);
    for (let i = 0; i + 1 < events.length; i++) {
      const a = events[i], b = events[i + 1];
      const f = b.fL;
      const x0 = a.endK * dx + X0, x1 = b.kx * dx + X0;
      let att = null;
      if (x1 - x0 >= minSecM && f && f.N >= Math.min(30, Math.max(8, Math.floor(0.5 * minSecM / dx))) && gateFit(f)) {
        const v = -f.slope / dx * 1000;
        if (v >= 0 && v <= MAX_ATT_DBKM) att = v;
      }
      sections.push({ x0: x0, x1: Math.max(x0, x1), att: att });
    }
    if (noEnd) {
      // the fibre runs past the display range: the last section is open-ended
      const e = events[events.length - 1];
      const x0 = e.endK * dx + X0, x1 = (Math.min(kA, n) - 1) * dx + X0;
      const f = fitWin(pw, Math.min(e.endK, Math.max(0, kA - 8)), Math.max(Math.min(e.endK, Math.max(0, kA - 8)) + 4, kA));
      let att = null;
      if (x1 - x0 >= minSecM && f && gateFit(f)) { const v = -f.slope / dx * 1000; if (v >= 0 && v <= MAX_ATT_DBKM) att = v; }
      sections.push({ x0: x0, x1: Math.max(x0, x1), att: att, flags: ['end-not-found'] });
    }
    const outEvents = [];
    let totalLoss = 0;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      let type = ev.type;
      const x = i === 0 ? 0 : ev.kx * dx + X0;
      if (ev.isEnd) type = 'end';
      else if (type === 'nonreflective' && ev.loss >= o.splitterThreshold && ev.flags.indexOf('extended') < 0 &&
        ev.levelAfter !== undefined && ev.flags.indexOf('short-section') < 0) {
        // backscatter must go on behind it: 4 dB over the floor on the fit, or (near the
        // noise, where a dB fit reads low) a linear mean 2 dB over the RMS noise across 50 W
        let ok = ev.levelAfter - floorDb >= 4;
        if (!ok) ok = backscatterBehind(Math.min(n, Math.max(ev.endK, Math.ceil(ev.kx + wS + settleAll) + 1))).ok;
        if (ok) type = 'splitter';
      }
      if (o.launchM > 0 && i > 0 && !ev.isEnd && Math.abs(x - o.launchM) <= Math.max(Math.min(3 * W, 0.5 * o.launchM), 20, 5 * dx)) type = 'launch';
      let cum;
      if (ev.isEnd) {
        const lvl = ev.levelBefore !== undefined ? ev.levelBefore : y0;
        cum = y0 - lvl; totalLoss = cum;
      } else if (i === 0) cum = 0;
      else if (ev.levelAfter !== undefined) cum = y0 - ev.levelAfter;
      else {
        const fR = ev.fR || (i + 1 < events.length ? events[i + 1].fL : null);
        cum = fR ? y0 - (fitVal(fR, ev.kx) - cancelledUpTo(ev.kx, true, events)) : NaN;
      }
      const flags = ev.flags.slice();
      if (ev.saturated && flags.indexOf('saturated') < 0) flags.push('saturated');
      outEvents.push({
        i: i + 1,
        k: Math.max(0, Math.round(x / dxOut)),
        x: x,
        type: type,
        loss: type === 'end' ? null : ev.loss,
        refl: ev.refl === undefined ? null : ev.refl,
        saturated: !!ev.saturated,
        sectionAttBefore: i > 0 ? sections[i - 1].att : 0,
        cumLoss: isFinite(cum) ? cum : 0,
        flags: flags,
        heightDb: ev.H !== undefined && ev.type === 'reflective' ? (i === 0 ? front.H : ev.H) : null,
        lengthM: ev.lengthM !== undefined ? ev.lengthM : null
      });
    }
    out.events = outEvents;
    const eLast = outEvents[outEvents.length - 1];
    out.endX = eLast ? eLast.x : (n - 1) * dx + X0;
    if (noEnd) {
      // no end: report the last analysable point and the loss up to it
      const kL = Math.max(0, Math.min(kA, n) - 1);
      const eL = events[events.length - 1];
      const fR = eL.fR || eL.fL;
      out.endX = kL * dx + X0;
      totalLoss = fR ? y0 - (fitVal(fR, kL) - cancelledUpTo(kL, true, events)) : (eLast ? eLast.cumLoss : 0);
    }
    out.totalLoss = isFinite(totalLoss) ? totalLoss : 0;
    out.sections = sections;
    out.noiseStartX = kN * dx + X0;
    if (o.debug) out.debug = { evs: events.map(function (e) { return { kx: e.kx, k0: e.k0, endK: e.endK, t: e.type, fL: e.fL ? [e.fL.a, e.fL.N, e.fL.slope, e.fL.c] : null, fR: e.fR ? [e.fR.a, e.fR.N, e.fR.slope, e.fR.c] : null, loss: e.loss }; }), big: bigEvents.map(function (e) { return [e.kx, e.step, e.type]; }), rc: out._rc || [], regions: regions, cands: cands, kN: kN, m: m, wR: wR, gL: gL, wP: wP, gap2: gap2, tm: tm };
    delete out._rc;
    return out;
  }

  // ------------------------------------------------------------------ measurement tools
  function idxOf(res, x) { return x / res.dx; }
  function avgRange(res, a, b) {
    const y = res.trace;
    a = Math.max(0, Math.floor(a)); b = Math.min(res.n, Math.ceil(b));
    if (b <= a) { const k = Math.max(0, Math.min(res.n - 1, a)); return y[k]; }
    let s = 0;
    for (let k = a; k < b; k++) s += y[k];
    return s / (b - a);
  }
  function levelAt(res, x) {
    const half = Math.max(0.5, 0.5 * res.pulseWidthM / res.dx);
    const c = idxOf(res, x);
    return avgRange(res, c - half, c + half + 1);
  }
  function twoPoint(res, xa, xb) {
    const a = levelAt(res, xa), b = levelAt(res, xb);
    const d = xb - xa;
    return { dB: a - b, dx: d, dBperKm: d !== 0 ? (a - b) / (d / 1000) : 0 };
  }
  function lsaFit(res, xa, xb) {
    const y = res.trace;
    let a = Math.max(0, Math.ceil(Math.min(xa, xb) / res.dx)), b = Math.min(res.n - 1, Math.floor(Math.max(xa, xb) / res.dx));
    const N = b - a + 1;
    if (N < 2) return { slope: 0, intercept: y[Math.max(0, Math.min(res.n - 1, a))], rms: 0, n: Math.max(0, N) };
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = a; k <= b; k++) { const x = k * res.dx; const v = y[k]; sx += x; sy += v; sxx += x * x; sxy += x * v; }
    const den = N * sxx - sx * sx;
    const beta = (N * sxy - sx * sy) / den;
    const alpha = (sy - beta * sx) / N;
    let ss = 0;
    for (let k = a; k <= b; k++) { const r = y[k] - (alpha + beta * k * res.dx); ss += r * r; }
    return { slope: -beta * 1000, intercept: alpha, rms: Math.sqrt(ss / N), n: N,
      levelA: alpha + beta * xa, levelB: alpha + beta * xb };
  }
  // Per-result context for the cursor tools: prefix sums and the dB noise model (cached).
  const _mctx = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function measureCtx(res) {
    let c = _mctx ? _mctx.get(res.trace) : null;
    if (c) return c;
    const W = res.pulseWidthM, dx = res.dx;
    const rx = res.rx || { tauLpM: 0.3 * W, sigmaGM: 0, tauRecM: W, peakFactor: 1 };
    const noiseDb = res.noiseRmsDb;
    c = { y: res.trace, n: res.n, dx: dx, W: W, rx: rx, wS: W / dx, tauS: rx.tauLpM / dx, sgS: rx.sigmaGM / dx,
      pf: Prefix(res.trace), noiseDb: noiseDb, floorDb: floorLevelOf(res), misfit: misfitOf(res), maxAtt: maxAttOf(res),
      sig: function (level) { return Math.max(dbSpread(Math.exp(0.4605170186 * (level - noiseDb))), 0.0008); } };
    c.m = Math.max(24, Math.ceil(4 * c.wS));
    c.minWin = Math.max(10, Math.ceil(1.5 * c.wS));
    if (_mctx) _mctx.set(res.trace, c);
    return c;
  }
  // is [j, e) clean backscatter? 1 yes, 0 no, -1 it is the noise floor (same tests as the analyser)
  function windowClean(c, j, e) {
    const pf = c.pf, dx = c.dx;
    const f = fitWin(pf, j, e);
    if (!f || f.N < 8) return 0;
    const q = Math.max(3, Math.floor(f.N / 4));
    const l0 = fitVal(f, j), l1 = fitVal(f, e - 1);
    if ((pf.S[e] - pf.S[e - q]) / q < c.floorDb + 3.5) return -1;
    if (Math.min(l0, l1) < c.floorDb + 3) return 0;
    const sdb = c.sig(Math.min(l0, l1));
    const r1 = (pf.S[j + q] - pf.S[j]) / q - (f.c + f.slope * (q - 1) / 2);
    const r4 = (pf.S[e] - pf.S[e - q]) / q - (f.c + f.slope * (e - q - j + (q - 1) / 2));
    const se = sdb / Math.sqrt(q) * 1.5;
    const first = (pf.S[j + 2] - pf.S[j]) / 2 - (f.c + f.slope * 0.5);
    const lastR = (pf.S[e] - pf.S[e - 2]) / 2 - (f.c + f.slope * (e - j - 1.5));
    const chiOk = f.v <= CHI_MAX * (sdb * sdb + c.misfit * c.misfit);
    const attKm = -f.slope / dx * 1000;
    const attSe = f.sxx > 0 ? sdb / Math.sqrt(f.sxx) / dx * 1000 : 0;
    const slopeOk = attKm < c.maxAtt + 3 * attSe && attKm > -1 - 3 * attSe;
    return (chiOk && slopeOk && Math.abs(r1 - r4) <= Math.max(3 * se, 0.004) &&
      Math.abs(first) < Math.max(3 * sdb, 0.008) && Math.abs(lastR) < Math.max(3 * sdb, 0.008)) ? 1 : 0;
  }
  function cleanAfter(c, j0, jMax) { // first j >= j0 starting a clean window
    const lens = [c.m, Math.floor(c.m / 2), Math.max(c.minWin, 12)];
    const step = Math.max(1, Math.floor(Math.min(c.m, c.minWin) / 8));
    for (let j = Math.max(0, j0); j < Math.min(jMax, c.n - 12); j += step) {
      for (let u = 0; u < 3; u++) {
        const e = Math.min(j + lens[u], c.n);
        if (e - j < 12) continue;
        const r = windowClean(c, j, e);
        if (r < 0) return { j: j, noisy: true };
        if (r > 0) return { j: j, len: e - j };
      }
    }
    return { j: Math.min(jMax, c.n - 12), capped: true };
  }
  function cleanBefore(c, e0, eMin) { // last e <= e0 ending a clean window
    const lens = [c.m, Math.floor(c.m / 2), Math.max(c.minWin, 12)];
    const step = Math.max(1, Math.floor(Math.min(c.m, c.minWin) / 8));
    for (let e = Math.min(c.n, e0); e > Math.max(12, eMin); e -= step) {
      for (let u = 0; u < 3; u++) {
        const j = Math.max(0, e - lens[u]);
        if (e - j < 12) continue;
        if (windowClean(c, j, e) > 0) return { e: e, len: e - j };
      }
    }
    return null;
  }
  // Two-window LSA splice loss at cursor x. Default windows are adaptive: the right window
  // starts where the trace is clean backscatter again (after the event's ramp, receiver
  // settling, reflective dead zone or saturation tail), the left window ends where the trace
  // is still clean before the cursor. Explicit leftM / rightM / gapM / gapLeftM override.
  function spliceLoss(res, x, o) {
    o = o || {};
    const c = measureCtx(res);
    const W = c.W, dx = c.dx, rx = c.rx;
    const k = x / dx;
    const dflt = Math.max(4 * W, 24 * dx, 50);
    const leftM = o.leftM !== undefined ? o.leftM : dflt;
    const rightM = o.rightM !== undefined ? o.rightM : dflt;
    let gapM = o.gapM, gapLeftM = o.gapLeftM;
    const gapMin = W + RX.nBox * rx.tauLpM + 2.5 * rx.sigmaGM + 2 * dx;
    if (gapM === undefined) {
      // receiver settling after a large drop (model): the transient must fall below 1 % of the
      // new level; estimated from the level before vs a far probe window
      const Lp = lsaFit(res, x - 3 * dx - dflt, x - 3 * dx);
      const yb = Lp.intercept - Lp.slope / 1000 * x;
      const pa = Math.min(c.n - 8, Math.ceil(k + (W + 10 * rx.tauLpM) / dx)), pb = Math.min(c.n, pa + c.m);
      const post = pb > pa ? (c.pf.S[pb] - c.pf.S[pa]) / (pb - pa) : yb;
      const drop = Math.max(0, yb - post);
      // compact receiver: only the laser's Gaussian tail needs extra room after a big drop
      const fr = drop > 0.3 ? 0.01 / Math.max(1e-9, Math.pow(10, drop / 5) - 1) : 0.5;
      const settle = rx.sigmaGM * Math.sqrt(Math.max(0, -2 * Math.log(Math.max(1e-15, fr) * 2.5066)));
      let gapModel = W + RX.nBox * rx.tauLpM + Math.max(2.5 * rx.sigmaGM, settle) + 2 * dx;
      // saturated reflection: also clear the recovery tail (worst-case overdrive)
      let pk = -1e9;
      for (let j = Math.max(0, Math.floor(k) - 2); j <= Math.min(c.n - 1, Math.ceil(k + c.wS + 3 * c.tauS + 2)); j++) if (c.y[j] > pk) pk = c.y[j];
      if (pk >= satLevelOf(res) - 0.05 && rx.tauRecM) {
        const Lb = Math.exp(0.4605170186 * yb);
        gapModel = Math.max(gapModel, W + RX.nBox * rx.tauLpM + rx.tauRecM * Math.log(Math.max(1, (rx.kTail || 0.1) * 10 * Math.pow(10, satLevelOf(res) / 5) / (0.005 * Lb))));
      }
      const j0 = Math.ceil(k + Math.max(gapMin, gapModel) / dx);
      const jMax = Math.ceil(k + (3 * W + 6 * RX.nBox * rx.tauLpM + 30 * (rx.tauRecM || W)) / dx) + 2 * c.m;
      const r = cleanAfter(c, j0, jMax);
      gapM = Math.max(gapMin, gapModel, (r.j - k) * dx);
    }
    if (gapLeftM === undefined) {
      const g0 = Math.max(dx, 2.5 * rx.sigmaGM) + dx;
      const e0 = Math.floor(k - g0 / dx);
      const r = cleanBefore(c, e0, e0 - 3 * c.m);
      gapLeftM = r ? Math.max(g0, (k - r.e + 1 + 1e-6) * dx) : g0; // lsaFit's end is inclusive
    }
    const L = lsaFit(res, x - gapLeftM - leftM, x - gapLeftM);
    const R = lsaFit(res, x + gapM, x + gapM + rightM);
    const yl = L.intercept - L.slope / 1000 * x;
    const yr = R.intercept - R.slope / 1000 * x;
    return yl - yr;
  }
  // Reflectance at cursor x: fit of the receiver's own response (unsaturated), or the
  // clip-limited IEC value from the peak height (saturated).
  function reflectanceAt(res, x) {
    const c = measureCtx(res);
    const W = c.W, dx = c.dx, y = c.y, rx = c.rx, st = res.settings;
    const k = Math.round(x / dx);
    const a = Math.max(0, Math.floor(k - 0.25 * c.wS - 2)), b = Math.min(c.n - 1, Math.ceil(k + c.wS + 3 * c.tauS + 2 * c.sgS + 2));
    // peak of the excess over the local fibre slope (a weak long-pulse bump sits on a slope)
    const pre0 = lsaFit(res, Math.max(0, x - 3 * dx - Math.max(4 * W, 24 * dx, 50)), x - 3 * dx);
    const sl = pre0.n >= 4 ? -pre0.slope / 1000 * dx : 0;
    let p = a;
    for (let j = a; j <= b; j++) if (y[j] - sl * j > y[p] - sl * p) p = j;
    let pm = p; // but saturation is judged on the raw maximum
    for (let j = a; j <= b; j++) if (y[j] > y[pm]) pm = j;
    if (y[pm] >= res.satLevelDb - 0.05) p = pm;
    const sat = y[p] >= res.satLevelDb - 0.05;
    const tp = templates(c.wS, c.sgS, c.tauS, 0);
    const kEv = Math.max(0, p - tp.gPeak);
    const front = kEv <= Math.ceil(0.5 * c.wS) + 2;
    let line = null;
    if (!front) {
      const g0 = Math.max(1, Math.ceil(2.5 * c.sgS)) + 1;
      const e0 = Math.min(k, kEv) - g0;
      const r = cleanBefore(c, e0, e0 - 3 * c.m);
      if (r) line = lineFit(y, r.e - r.len, r.e);
    } else {
      const r = cleanAfter(c, Math.ceil(2 * c.wS + RX.nBox * c.tauS + 5 * c.sgS), Math.ceil(12 * c.wS + 20 * c.tauS) + 4 * c.m);
      if (!r.noisy && !r.capped) line = lineFit(y, r.j, Math.min(c.n, r.j + Math.max(Math.ceil(4 * c.wS), 64)));
    }
    if (!line) { // fall back: straight LSA just before the cursor
      const L = lsaFit(res, Math.max(0, x - 2 * dx - Math.max(4 * W, 24 * dx, 50)), x - 2 * dx);
      line = { a: 0, slope: -L.slope / 1000 * dx, c: L.intercept };
    }
    const base = function (j) { return fitVal(line, j); };
    const H = y[p] - base(front ? 0 : kEv);
    let R = null;
    if (!sat) {
      // the event starts between (peak - template peak offset) and the peak itself
      const kLo = front ? 0 : Math.max(0, kEv - Math.ceil(0.25 * c.wS) - 3), kHi = front ? 0 : Math.max(kEv + 3, p);
      const f = fitReflection(y, c.n, c.wS, c.sgS, c.tauS, base, kLo, kHi, res.satLevelDb, front);
      if (f) R = st.bsc + 10 * Math.log10(st.pulseNs) + 10 * Math.log10(f.a);
    }
    if (R === null && H > 0.005) R = reflFromH(H, st.bsc, st.pulseNs, rx.peakFactor);
    return { refl: R, heightDb: H, saturated: sat, peakX: p * dx };
  }
  function orl(res) {
    const y = res.trace, n = res.n;
    const sig = Math.pow(10, floorLevelOf(res) / 5);
    let s = 0;
    for (let k = 0; k < n; k++) {
      const L = Math.pow(10, y[k] / 5);
      if (L > 3 * sig) s += L;
    }
    s *= res.dx / res.pulseWidthM;
    return s > 0 ? -10 * Math.log10(s) : Infinity;
  }

  // ------------------------------------------------------------------ nominal dead zones
  const _dzCache = {};
  function deadZones(pulseNs, lambda) {
    const lam = lambda || 1550;
    const key = pulseNs + ':' + lam;
    if (_dzCache[key]) return _dzCache[key];
    const r = measureDeadZones(pulseNs, lam, -45);
    const v = { edz: r.edz, adz: r.adz, adzSat: r.adzSat };
    _dzCache[key] = v;
    return v;
  }
  // Noiseless measurement on a fine grid. R = reference reflectance; if the IEC peak
  // for R is below 3.5 dB (long pulses) R is raised so the peak is 3.8 dB, since a
  // -45 dB event sits under the backscatter of a 10 us pulse.
  function measureDeadZones(pulseNs, lambda, R) {
    const lam = lambda || 1550;
    const ior = atLambda(DEFAULT_IOR, lam);
    const bs = atLambda(DEFAULT_BSC, lam);
    const Hdb = function (Rv) { return 5 * Math.log10(1 + Math.pow(10, (Rv - bs - 10 * Math.log10(pulseNs)) / 10)); };
    let Ruse = R;
    if (Hdb(Ruse) < 3.5) Ruse = bs + 10 * Math.log10(pulseNs) + 10 * Math.log10(Math.pow(10, 3.8 / 5) - 1);
    const W = pulseWidthM(pulseNs, ior);
    const zEv = Math.max(200, 6 * W);
    const tail = Math.max(300, 12 * W + 200);
    const fibLen = zEv + tail;
    const rangeM = 1.25 * fibLen + 4 * W;
    const pts = Math.min(1 << 20, Math.max(4000, Math.ceil(rangeM / (W / 40))));
    const mk = function (Rv) {
      return { elements: [ { t: 'fiber', len: zEv }, { t: 'connector', loss: 0, refl: Rv }, { t: 'fiber', len: tail }, { t: 'end', refl: null } ] };
    };
    const st = { lambda: lam, pulseNs: pulseNs, rangeM: rangeM, avgSec: 180, ior: ior, frontRefl: null, points: pts };
    const res = simulate(mk(Ruse), st, { noiseless: true });
    const ref = simulate({ elements: [ { t: 'fiber', len: fibLen }, { t: 'end', refl: null } ] }, st, { noiseless: true });
    const dx = res.dx, y = res.trace, yb = ref.trace;
    const k0 = Math.round(zEv / dx);
    const kStop = Math.floor((fibLen - 2 * W) / dx);
    let p = k0;
    const pe = Math.min(res.n - 1, k0 + Math.ceil(3 * W / dx) + 200);
    for (let j = k0; j <= pe; j++) if (y[j] > y[p]) p = j;
    const lvl = y[p] - 1.5;
    let a = p, b = p;
    while (a > 0 && y[a] > lvl) a--;
    while (b < res.n - 1 && y[b] > lvl) b++;
    const xa = (a + (lvl - y[a]) / (y[a + 1] - y[a])) * dx;
    const xb = (b - 1 + (y[b - 1] - lvl) / (y[b - 1] - y[b])) * dx;
    const edz = xb - xa;
    let last = p;
    for (let j = p; j < kStop; j++) if (Math.abs(y[j] - yb[j]) > 0.5) last = j;
    const adz = (last + 1) * dx - zEv;
    // saturating -14 dB
    const res2 = simulate(mk(-14), st, { noiseless: true });
    const y2 = res2.trace;
    let last2 = k0;
    for (let j = k0; j < kStop; j++) if (Math.abs(y2[j] - yb[j]) > 0.5) last2 = j;
    const adzSat = (last2 + 1) * dx - zEv;
    return { edz: edz, adz: adz, adzSat: adzSat, reflUsed: Ruse, sat2: y2[Math.round((zEv + W / 2) / dx)] >= SAT_DB - 0.01 };
  }

  // ------------------------------------------------------------------ auto settings / reverse
  function autoSettings(link, lambda) {
    const lam = lambda || 1550;
    const ior = atLambda(DEFAULT_IOR, lam);
    // walk the main path: optical length and one-way loss up to the end/break. Like a real
    // auto mode's test shot, the first splitter counts as the detected end of the fibre
    // (the trace behind a PON splitter is too weak to size the pulse on).
    const els = (link && link.elements) || [];
    let opt = 0, loss = 0, detOpt = null, detLoss = null;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el) continue;
      if (el.t === 'fiber') {
        const p = fiberParams(el, lam);
        const L = Math.max(0, el.len || 0);
        opt += p.n * L; loss += (p.att + p.extra) * L / 1000;
      } else if (el.t === 'connector') loss += lossOf(el.loss, lam, 0.25);
      else if (el.t === 'mech') loss += lossOf(el.loss, lam, 0.2);
      else if (el.t === 'splice') loss += lossOf(el.loss, lam, 0.03);
      else if (el.t === 'bend' || el.t === 'crack') loss += lossOf(el.loss, lam, 0);
      else if (el.t === 'splitter') {
        if (detOpt === null) { detOpt = opt; detLoss = loss; }
        const N = Math.max(1, el.ratio || 2);
        loss += 10 * Math.log10(N) + (el.excess !== undefined ? atLambda(el.excess, lam) : splitterExcess(N));
      } else if (el.t === 'break' || el.t === 'end') break;
    }
    const len = opt / ior;
    if (detOpt === null) { detOpt = opt; detLoss = loss; }
    const detLen = detOpt / ior;
    let rangeM = RANGES_M[RANGES_M.length - 1];
    for (let i = 0; i < RANGES_M.length; i++) if (RANGES_M[i] >= 1.5 * len) { rangeM = RANGES_M[i]; break; }
    // pulse: never wider than 2 % of the detected length (resolution), and within that cap
    // the shortest pulse that reaches the detected end with a margin over the noise
    const capW = 0.02 * detLen;
    let cap = PULSES_NS[0];
    for (let i = 0; i < PULSES_NS.length; i++) if (pulseWidthM(PULSES_NS[i], ior) <= capW) cap = PULSES_NS[i];
    const floorByRange = { 500: 5, 1000: 5, 2000: 10, 5000: 30, 10000: 50, 20000: 100, 40000: 100, 80000: 1000, 120000: 2500, 160000: 5000 };
    const minP = Math.min(floorByRange[rangeM] || 100, cap);
    const margin = 8; // display dB between the backscatter at the detected end and the RMS noise
    let pulseNs = cap;
    for (let i = 0; i < PULSES_NS.length; i++) {
      const p = PULSES_NS[i];
      if (p < minP) continue;
      if (p > cap) break;
      if (dynamicRange(lam, p, 30) - detLoss >= margin) { pulseNs = p; break; }
    }
    return { rangeM: rangeM, pulseNs: pulseNs, avgSec: 30 };
  }

  function reverseLink(link) {
    const els = (link && link.elements) || [];
    const main = [];
    let term = null;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el) continue;
      if (el.t === 'break') throw new Error('reverseLink: link ends in a break; shoot the far end only on intact fibre');
      if (el.t === 'end') { term = el; break; }
      main.push(el);
    }
    const rev = [];
    for (let i = main.length - 1; i >= 0; i--) {
      const el = Object.assign({}, main[i]);
      if (el.t === 'splitter') { delete el.otherBranches; }
      rev.push(el);
    }
    rev.push({ t: 'end', refl: term ? (term.refl === undefined ? -14.7 : term.refl) : null, label: 'near end (open)' });
    return { elements: rev, traffic: (link && link.traffic) ? link.traffic.slice() : [], meta: Object.assign({}, (link && link.meta) || {}, { reversed: true }) };
  }

  // Optional: exercise the hot paths once so the first real analysis is not paying for the
  // JIT (the UI can call this at idle). Costs a few hundred ms, returns nothing.
  function warmup() {
    const lk = { elements: [{ t: 'fiber', len: 1000 }, { t: 'connector', loss: 0.3, refl: -50 }, { t: 'fiber', len: 4000 },
      { t: 'splice', loss: 0.1 }, { t: 'fiber', len: 4000 }, { t: 'end', refl: -14.7 }] };
    for (let i = 0; i < 4; i++) {
      analyze(simulate(lk, { lambda: 1550, pulseNs: i % 2 ? 30 : 100, rangeM: 10000, avgSec: 10, seed: i }));
    }
  }

  // ------------------------------------------------------------------ export
  const BSEngine = {
    VERSION: '1.0',
    WAVELENGTHS: WAVELENGTHS,
    PULSES_NS: PULSES_NS,
    RANGES_M: RANGES_M,
    AVG_SEC: AVG_SEC,
    FIBER_TYPES: FIBER_TYPES,
    DEFAULT_IOR: DEFAULT_IOR,
    DEFAULT_BSC: DEFAULT_BSC,
    SAT_LEVEL_DB: SAT_DB,
    RX: RX,
    atLambda: atLambda,
    pulseWidthM: pulseWidthM,
    dynamicRange: dynamicRange,
    deadZones: deadZones,
    linkLength: linkLength,
    autoSettings: autoSettings,
    reverseLink: reverseLink,
    createAcquisition: createAcquisition,
    rxModel: rxModel,
    dbSpread: dbSpread,
    simulate: simulate,
    analyze: analyze,
    measure: { levelAt: levelAt, twoPoint: twoPoint, lsa: lsaFit, spliceLoss: spliceLoss, reflectance: reflectanceAt, orl: orl },
    warmup: warmup,
    iecHeight: function (R, bs, pulseNs) { return 5 * Math.log10(1 + Math.pow(10, (R - bs - 10 * Math.log10(pulseNs)) / 10)); },
    _measureDeadZones: measureDeadZones,
    _mulberry32: mulberry32
  };
  root.BSEngine = BSEngine;
  if (typeof module !== 'undefined') module.exports = BSEngine;
})(typeof globalThis !== 'undefined' ? globalThis : this);
