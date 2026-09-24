/* BACKSCATTER route model: physical as-built -> engine link, map, judging.
 * globalThis.BSRoute. Units: as-built in feet, links in meters (SPEC section 1, 4).
 * Owner: scenario agent. No DOM, no dependencies.
 */
'use strict';
(function () {
  const FT = 0.3048;
  const TIA = ['Blue', 'Orange', 'Green', 'Brown', 'Slate', 'White', 'Red', 'Black', 'Yellow', 'Violet', 'Rose', 'Aqua'];

  // Group index per fiber type (SPEC section 2). Used only if BSEngine is not loaded.
  const N_FALLBACK = {
    G652D: { 1310: 1.4676, 1550: 1.4682, 1625: 1.4686, 1650: 1.4688 },
    G657A1: { 1310: 1.4674, 1550: 1.4679, 1625: 1.4683, 1650: 1.4685 },
    G655: { 1310: 1.4700, 1550: 1.4700, 1625: 1.4702, 1650: 1.4703 },
    LEGACY: { 1310: 1.4675, 1550: 1.4681, 1625: 1.4685, 1650: 1.4687 }
  };

  // Backscatter coefficient per fiber type, dB @ 1 ns (SPEC section 2). Fallback if BSEngine is absent.
  const BS_FALLBACK = {
    G652D: { 1310: -79.4, 1550: -81.7, 1625: -82.2, 1650: -82.5 },
    G657A1: { 1310: -78.9, 1550: -81.1, 1625: -81.6, 1650: -81.9 },
    G655: { 1310: -78.4, 1550: -80.6, 1625: -81.1, 1650: -81.4 },
    LEGACY: { 1310: -79.6, 1550: -81.9, 1625: -82.4, 1650: -82.7 }
  };
  const BS_SIGMA = 0.1;        // fiber-to-fiber backscatter coefficient spread, dB (10log), per reel section

  const JUMPER_M = 2;          // test jumper OTDR -> FDP when no launch cable is used
  const PATCH_PIGTAIL_M = 1.5; // pigtail each side of a cabinet patch
  const HIT_FT = 250;          // crew walk radius (SPEC 4.2)
  const AT_POLE_FT = 30;       // a fault this close to a pole counts as "at" the pole

  // ------------------------------------------------------------------ helpers
  function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; }
  function fnv(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return h >>> 0;
  }
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function rnd(key) { return mulberry32(fnv(String(key)))(); }
  function round(v, d) { const p = Math.pow(10, d || 0); return Math.round(v * p) / p; }

  function atLambda(v, lambda) {
    const E = globalThis.BSEngine;
    if (E && typeof E.atLambda === 'function') return E.atLambda(v, lambda);
    if (typeof v === 'number') return v;
    if (!v || typeof v !== 'object') return 0;
    const ks = Object.keys(v).map(Number).filter(isFinite).sort((a, b) => a - b);
    if (!ks.length) return 0;
    if (v[lambda] != null) return v[lambda];
    if (ks.length === 1) return v[ks[0]];
    let a = ks[0], b = ks[1];
    for (let i = 0; i < ks.length - 1; i++) { a = ks[i]; b = ks[i + 1]; if (lambda <= b) break; }
    return v[a] + (v[b] - v[a]) * (lambda - a) / (b - a);
  }
  function groupIndex(type, lambda) {
    const E = globalThis.BSEngine;
    const T = (E && E.FIBER_TYPES && E.FIBER_TYPES[type]) ? E.FIBER_TYPES[type].n : null;
    return atLambda(T || N_FALLBACK[type] || N_FALLBACK.G652D, lambda);
  }
  function scaleLoss(v, f) {
    if (typeof v === 'number') return round(v * f, 3);
    if (!v || typeof v !== 'object') return v;
    const o = {};
    for (const k of Object.keys(v)) o[k] = round(v[k] * f, 3);
    return o;
  }
  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }

  // ------------------------------------------------------------ road smoothing
  // Centripetal Catmull-Rom (alpha 0.5): no cusps or self loops on uneven spacing.
  function crPoint(p0, p1, p2, p3, u) {
    const d = (a, b) => Math.max(1e-6, Math.pow(Math.hypot(b[0] - a[0], b[1] - a[1]), 0.5));
    const t0 = 0, t1 = t0 + d(p0, p1), t2 = t1 + d(p1, p2), t3 = t2 + d(p2, p3);
    const t = t1 + (t2 - t1) * u;
    const L = (a, b, ta, tb) => [((tb - t) * a[0] + (t - ta) * b[0]) / (tb - ta), ((tb - t) * a[1] + (t - ta) * b[1]) / (tb - ta)];
    const A1 = L(p0, p1, t0, t1), A2 = L(p1, p2, t1, t2), A3 = L(p2, p3, t2, t3);
    const B1 = L(A1, A2, t0, t2), B2 = L(A2, A3, t1, t3);
    return L(B1, B2, t1, t2);
  }
  function smoothIdx(pts, opts) {
    opts = opts || {};
    const closed = !!opts.closed;
    const step = num(opts.step, 3); // map units per output sample
    if (!pts || pts.length < 3) return { path: (pts || []).map(p => [p[0], p[1]]), ctrl: (pts || []).map((p, i) => i) };
    const n = pts.length;
    const get = (i) => {
      if (closed) return pts[((i % n) + n) % n];
      if (i < 0) return [2 * pts[0][0] - pts[1][0], 2 * pts[0][1] - pts[1][1]];
      if (i >= n) return [2 * pts[n - 1][0] - pts[n - 2][0], 2 * pts[n - 1][1] - pts[n - 2][1]];
      return pts[i];
    };
    const out = [], ctrl = [];
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2);
      const len = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      const k = Math.max(3, Math.ceil(len / step));
      ctrl.push(out.length);
      for (let j = 0; j < k; j++) {
        const q = crPoint(p0, p1, p2, p3, j / k);
        out.push([round(q[0], 2), round(q[1], 2)]);
      }
    }
    if (!closed) { ctrl.push(out.length); out.push([pts[n - 1][0], pts[n - 1][1]]); }
    return { path: out, ctrl };
  }
  function smooth(pts, opts) { return smoothIdx(pts, opts).path; }
  function arcTable(path) {
    const cum = [0];
    for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
    return cum;
  }
  function pointOnPath(path, cum, s) {
    const total = cum[cum.length - 1];
    s = Math.max(0, Math.min(total, s));
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
    const seg = cum[hi] - cum[lo] || 1;
    const f = (s - cum[lo]) / seg;
    return [path[lo][0] + (path[hi][0] - path[lo][0]) * f, path[lo][1] + (path[hi][1] - path[lo][1]) * f];
  }

  // -------------------------------------------------------------------- layout
  function spanTypeOf(prev, s) {
    if (s.bridge) return 'bridge';
    if (s.aerial) return 'aerial';
    if (s.underground) return 'ug';
    const ugKinds = { hut: 1, handhole: 1, vault: 1, cabinet: 1 };
    if (ugKinds[s.kind] || (prev && ugKinds[prev.kind])) return 'ug';
    return 'aerial';
  }

  const cache = new WeakMap();

  function layout(scn) {
    if (cache.has(scn)) return cache.get(scn);
    const c = scn.cable || {};
    const efl = num(c.efl, 0.006), sag = num(c.sag, 0.004), ugx = num(c.ugExcess, 0);
    const hut = scn.hut || {};
    const ifcM = num(hut.ifcFt, 0) * FT;
    const es = hut.entranceSplice || {};
    const reelsById = {};
    for (const r of (scn.reels || [])) reelsById[r.id] = r;
    const r0 = (scn.reels && scn.reels[0]) || { id: 'R-1', markStart: 0, markDir: 1 };
    const shown = new Set(scn.marksShownAt || []);
    const S = scn.structures || [];

    let reel = r0.id, rStart = num(r0.markStart, 0), rDir = r0.markDir === -1 ? -1 : 1, rCab0 = 0;
    let ftype = c.fiberType || 'G652D';
    const fib = (cab) => ifcM + cab * (1 + efl) * FT;
    const markAt = (cab) => Math.round(rStart + rDir * (cab - rCab0));

    const typeSections = [{ at: 0, type: hut.ifcType || c.fiberType || 'G652D' }, { at: ifcM, type: ftype }];
    const reelSections = [{ at: 0, reel: 'IFC' }, { at: ifcM, reel: r0.id }];
    const out = [];
    let g = 0, cab = 0;

    for (let i = 0; i < S.length; i++) {
      const s = S[i], prev = i > 0 ? S[i - 1] : null;
      const o = {
        id: s.id, kind: s.kind || 'pole', label: s.label || s.id, index: i,
        spanFt: 0, spanType: null, spanCableFt: 0,
        riserFt: num(s.riserFt, 0), slackFt: num(s.slackFt, 0),
        splice: null, patch: s.patch ? clone(s.patch) : null, end: s.end ? clone(s.end) : null,
        note: s.note || null
      };
      let cableIn, cableOut, point, markInTrue, markOutTrue, reelIn, reelOut;
      if (i === 0) {
        cableIn = 0;
        point = 0;
        cableOut = num(es.coilFt, 0);
        reelIn = reel;
        markInTrue = markAt(0);
        markOutTrue = markAt(cableOut);
        reelOut = reel;
      } else {
        o.spanFt = num(s.spanFt, 0);
        o.spanType = spanTypeOf(prev, s);
        o.spanCableFt = s.spanCableFt != null ? s.spanCableFt
          : o.spanFt * (o.spanType === 'aerial' ? 1 + sag : 1 + ugx);
        g += o.spanFt;
        cab += o.spanCableFt;
        cableIn = cab;
        reelIn = reel;
        markInTrue = markAt(cableIn);
        if (s.splice) {
          const sp = s.splice;
          const coil = num(sp.coilFt, 50);
          point = cableIn + o.riserFt + o.slackFt + coil;
          const endOld = markAt(point);
          o.splice = {
            id: sp.id || ('SC-' + s.id), coilFt: coil, reelBefore: reel, markEndBefore: endOld,
            fiberTypeBefore: ftype, fiberTypeAfter: sp.fiberTypeAfter || ftype, reelAfter: sp.reelAfter || reel,
            markStartAfter: null, fiberM: fib(point), note: sp.note || null
          };
          if (sp.reelAfter) {
            const r = reelsById[sp.reelAfter] || {};
            reelSections.push({ at: fib(point), reel: sp.reelAfter });
            reel = sp.reelAfter;
            rStart = num(sp.markStart, num(r.markStart, 0));
            rDir = (sp.markDir != null ? sp.markDir : r.markDir) === -1 ? -1 : 1;
            rCab0 = point;
          }
          o.splice.markStartAfter = markAt(point);
          if (sp.fiberTypeAfter && sp.fiberTypeAfter !== ftype) {
            ftype = sp.fiberTypeAfter;
            typeSections.push({ at: fib(point), type: ftype });
          }
          cableOut = point + coil;
        } else {
          point = cableIn + o.riserFt + o.slackFt / 2;
          cableOut = cableIn + o.riserFt + o.slackFt;
        }
        markOutTrue = markAt(cableOut);
        reelOut = reel;
      }
      cab = cableOut;
      o.groundFt = g;
      o.cableInFt = round(cableIn, 1);
      o.cableOutFt = round(cableOut, 1);
      o.pointCableFt = round(point, 1);
      o.fiberInM = round(i === 0 ? 0 : fib(cableIn), 2);
      o.fiberOutM = round(fib(cableOut), 2);
      o.pointFiberM = round(i === 0 ? 0 : fib(point), 2);
      o.trueMarkIn = markInTrue;
      o.trueMarkOut = markOutTrue;
      o.mark = shown.has(s.id) ? markInTrue : null;
      o.markOut = shown.has(s.id) ? markOutTrue : null;
      o.reel = reelIn;
      o.reelOut = reelOut;
      o.fiberType = ftype;
      out.push(o);
    }

    // Map: smooth the road, then place structures by ground distance. Optional map.anchors
    // {structureId: roadVertexIndex} pin structures (bridge handholes, cabinets) to road vertices;
    // ground distance maps piecewise-linearly onto arc length between anchors.
    const map = scn.map || {};
    const road = map.road && map.road.length >= 2 ? map.road : [[40, 310], [960, 310]];
    const sm = smoothIdx(road, { step: 3 });
    const path = sm.path;
    const cum = arcTable(path);
    const totalGround = g || 1;
    const arcLen = cum[cum.length - 1];
    const knots = [[0, 0]];
    const anchors = map.anchors || {};
    for (const o of out) {
      const vi = anchors[o.id];
      if (vi == null || vi < 0 || vi >= sm.ctrl.length) continue;
      knots.push([o.groundFt, cum[sm.ctrl[vi]]]);
    }
    knots.push([totalGround, arcLen]);
    knots.sort((a, b) => a[0] - b[0]);
    const groundToArc = (gf) => {
      for (let i = 0; i < knots.length - 1; i++) {
        const a = knots[i], b = knots[i + 1];
        if (gf <= b[0] || i === knots.length - 2) {
          const span = (b[0] - a[0]) || 1;
          return a[1] + (b[1] - a[1]) * Math.max(0, Math.min(1, (gf - a[0]) / span));
        }
      }
      return arcLen;
    };
    for (const o of out) {
      const p = pointOnPath(path, cum, groundToArc(o.groundFt));
      o.x = round(p[0], 1); o.y = round(p[1], 1);
    }

    const last = out[out.length - 1] || { cableOutFt: 0, fiberOutM: 0 };
    const res = {
      structures: out,
      totalGroundFt: g,
      totalCableFt: last.cableOutFt,
      totalFiberM: last.fiberOutM,
      ifcM: round(ifcM, 2),
      efl, sag, ugExcess: ugx,
      typeSections,
      reelSections,
      roadPath: path,
      roadArcLen: arcLen,
      groundToArc,
      ftPerUnit: g / (arcLen || 1)
    };
    cache.set(scn, res);
    return res;
  }

  function structIndex(scn, id) {
    const L = layout(scn);
    for (let i = 0; i < L.structures.length; i++) if (L.structures[i].id === id) return i;
    return -1;
  }

  // Fiber meters (from the FDP) of a ground point `offsetFt` past structure `at`.
  function spanFactor(L, idx) {
    const next = L.structures[idx + 1];
    if (!next) return 1;
    return next.spanFt > 0 ? next.spanCableFt / next.spanFt : 1;
  }
  function fiberAtOffset(scn, atId, offsetFt, opts) {
    const L = layout(scn);
    const i = structIndex(scn, atId);
    if (i < 0) throw new Error('BSRoute: unknown structure ' + atId + ' in ' + scn.id);
    const s = L.structures[i];
    let cab;
    if (opts && opts.inSlack) {
      const frac = num(opts.slackFrac, 0.5);
      cab = s.cableInFt + s.riserFt + s.slackFt * frac;
    } else {
      cab = s.cableOutFt + num(offsetFt, 0) * spanFactor(L, i);
    }
    return { cableFt: cab, fiberM: L.ifcM + cab * (1 + L.efl) * FT, groundFt: s.groundFt + (opts && opts.inSlack ? 0 : num(offsetFt, 0)), idx: i };
  }

  // ----------------------------------------------------------- strand helpers
  function strandInfo(n, count) {
    n = Math.max(1, n | 0);
    const tube = Math.ceil(n / 12);
    const pos = ((n - 1) % 12) + 1;
    const tc = TIA[(tube - 1) % 12] + (tube > 12 ? '/Black' : '');
    const fc = TIA[pos - 1];
    const valid = !count || n <= count;
    return {
      strand: n, tube, fiber: pos, tubeColor: tc, fiberColor: fc, valid,
      label: 'Tube ' + tube + ' (' + tc + ') ' + fc,
      short: 'T' + tube + ' ' + tc.slice(0, 2).toUpperCase() + '/' + fc.slice(0, 2).toUpperCase()
    };
  }

  function resolveStrands(spec, count) {
    if (spec === 'all' || spec == null) { const a = []; for (let i = 1; i <= count; i++) a.push(i); return a; }
    if (Array.isArray(spec)) return spec.slice();
    return [];
  }

  function spliceVar(scn, key, strand, base) {
    const r = rnd(scn.id + '|' + key + '|' + strand);
    const f = 0.3 + 1.7 * Math.pow(r, 1.3);
    return round(Math.max(0.005, base * f), 3);
  }

  function connVar(scn, key, strand, base) {
    const r = rnd(scn.id + '|c|' + key + '|' + strand);
    return round(base * (0.7 + 0.8 * r), 3);
  }

  // Seeded per reel section and strand: Gaussian, sigma BS_SIGMA, clamped to +/-3 sigma.
  function bsOffset(scn, reel, s) {
    const u1 = Math.max(1e-9, rnd(scn.id + '|bs1|' + reel + '|' + s)), u2 = rnd(scn.id + '|bs2|' + reel + '|' + s);
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return round(Math.max(-3 * BS_SIGMA, Math.min(3 * BS_SIGMA, BS_SIGMA * z)), 3);
  }
  function bsFor(type, off) {
    const E = globalThis.BSEngine;
    const base = (E && E.FIBER_TYPES && E.FIBER_TYPES[type]) ? E.FIBER_TYPES[type].bs : (BS_FALLBACK[type] || BS_FALLBACK.G652D);
    const o = {};
    for (const k of Object.keys(base)) o[k] = round(base[k] + off, 3);
    return o;
  }

  function isLit(scn, s) { return !!(scn.strands && Array.isArray(scn.strands.lit) && scn.strands.lit.indexOf(s) >= 0); }
  function trafficOf(scn, s) {
    const st = scn.strands || {};
    if (!isLit(scn, s)) return [];
    if (st.trafficByStrand && st.trafficByStrand[s]) return st.trafficByStrand[s].slice();
    return (st.traffic || [1310, 1490, 1550]).slice();
  }

  // ------------------------------------------------------------ fault geometry
  function faultAffects(scn, f, s) {
    const count = (scn.cable && scn.cable.count) || 144;
    if (f.perStrand && Object.prototype.hasOwnProperty.call(f.perStrand, s)) return f.perStrand[s] !== null;
    return resolveStrands(f.strands, count).indexOf(s) >= 0;
  }

  // Returns [{pos, el}] element insertions (fiber meters from FDP) for strand s,
  // plus crush sections and replacement directives.
  function faultElements(scn, L, f, s) {
    const res = { points: [], sections: [], replace: null };
    if (!faultAffects(scn, f, s)) return res;
    const ps = f.perStrand && f.perStrand[s] ? f.perStrand[s] : null;
    const params = Object.assign({}, f.params || {}, ps || {});
    const type = (ps && (ps.type || ps.t)) || f.type;
    const vary = num(params.vary, 0);
    const vf = vary ? (1 - vary + 2 * vary * rnd(scn.id + '|' + f.id + '|v|' + s)) : 1;
    const label = f.label || ('Fault ' + f.id);

    if (type === 'connector' || type === 'splice') {
      res.replace = { at: f.at, type, loss: params.loss != null ? scaleLoss(params.loss, vf) : undefined, refl: params.refl, label: params.label };
      return res;
    }
    const base = fiberAtOffset(scn, f.at, f.offsetFt, { inSlack: f.inSlack, slackFrac: f.slackFrac });
    const perFt = (1 + L.efl) * FT * spanFactor(L, base.idx);
    const mkEl = (t, p) => {
      if (t === 'break') return { t: 'break', refl: p.refl != null ? p.refl : null, label };
      if (t === 'bend') return { t: 'bend', loss: scaleLoss(p.loss, vf), label };
      if (t === 'crack') return { t: 'crack', loss: scaleLoss(p.loss, vf), refl: p.refl != null ? p.refl : -45, label };
      if (t === 'mech') return { t: 'mech', loss: p.loss != null ? p.loss : 0.2, refl: p.refl != null ? p.refl : -45, label };
      if (t === 'splice') return { t: 'splice', loss: scaleLoss(p.loss, vf), label };
      return null;
    };
    if (type === 'crush') {
      const lenM = num(params.lengthFt, 20) * (1 + L.efl) * FT;
      res.sections.push({ a: base.fiberM, b: base.fiberM + lenM, extraAtt: scaleLoss(params.extraAtt, vf), label });
      return res;
    }
    if (type === 'multi') {
      const evs = params.events || [];
      for (const e of evs) {
        const t = e.t || e.type;
        const pos = base.fiberM + num(e.dFt, 0) * perFt;
        if (t === 'crush') {
          res.sections.push({ a: pos, b: pos + num(e.lengthFt, 5) * (1 + L.efl) * FT, extraAtt: scaleLoss(e.extraAtt, vf), label });
        } else {
          const el = mkEl(t, e);
          if (el) res.points.push({ pos, el });
        }
      }
      return res;
    }
    const el = mkEl(type, params);
    if (el) res.points.push({ pos: base.fiberM, el });
    return res;
  }

  // ------------------------------------------------------------- build events
  // Full forward event list for strand s (not truncated at breaks).
  function forwardEvents(scn, s) {
    const L = layout(scn);
    const hut = scn.hut || {};
    const count = (scn.cable && scn.cable.count) || 144;
    const pts = [];
    let seq = 0;
    const push = (pos, el, role) => pts.push({ pos, el, role: role || null, seq: seq++ });
    const faults = scn.faults || [];
    const faultRes = faults.map(f => faultElements(scn, L, f, s));
    const replaceAt = (id, type) => {
      for (const r of faultRes) if (r.replace && r.replace.at === id && r.replace.type === type) return r.replace;
      return null;
    };

    // FDP mated pair (the launch or test jumper lands here). Fiber position 0.
    const hutId = L.structures[0] ? L.structures[0].id : 'HUT';
    const fdp = hut.fdp || {};
    let fdpEl = { t: 'connector', loss: connVar(scn, 'FDP', s, num(fdp.loss, 0.15)), refl: num(fdp.refl, -55), label: 'FDP' };
    const rf = replaceAt(hutId, 'connector');
    if (rf) fdpEl = { t: 'connector', loss: rf.loss != null ? rf.loss : fdpEl.loss, refl: rf.refl != null ? rf.refl : fdpEl.refl, label: 'FDP' };
    push(0, fdpEl, 'fdp');

    // Entrance splice (IFC -> OSP)
    const es = hut.entranceSplice || {};
    let esEl = { t: 'splice', loss: spliceVar(scn, 'ES', s, num(es.loss, 0.04)), label: 'Entrance splice' };
    if (es.lossByStrand && es.lossByStrand[s] != null) esEl.loss = es.lossByStrand[s];
    push(L.ifcM, esEl, 'entrance');

    for (let i = 1; i < L.structures.length; i++) {
      const o = L.structures[i];
      const raw = scn.structures[i];
      if (raw.splice) {
        const sp = raw.splice;
        let loss = (sp.lossByStrand && sp.lossByStrand[s] != null) ? sp.lossByStrand[s] : spliceVar(scn, o.splice.id, s, num(sp.loss, 0.03));
        const rsp = replaceAt(o.id, 'splice');
        if (rsp && faultAffects(scn, faults.find(f => f.at === o.id && f.type === 'splice') || {}, s) && rsp.loss != null) loss = rsp.loss;
        push(o.pointFiberM, { t: 'splice', loss, label: o.splice.id }, 'splice');
      }
      if (raw.patch) {
        const pa = raw.patch;
        const inPatch = pa.strands === 'all' || (Array.isArray(pa.strands) && pa.strands.indexOf(s) >= 0);
        if (inPatch) {
          let cl = connVar(scn, o.id + '|patch', s, num(pa.loss, 0.25)), cr = num(pa.refl, -55);
          const rc = replaceAt(o.id, 'connector');
          if (rc && faultAffects(scn, faults.find(f => f.at === o.id && f.type === 'connector') || {}, s)) {
            if (rc.loss != null) cl = rc.loss;
            if (rc.refl != null) cr = rc.refl;
          }
          const p = o.pointFiberM;
          push(p - PATCH_PIGTAIL_M, { t: 'splice', loss: spliceVar(scn, o.id + '|pin', s, 0.03), label: o.id + ' pigtail' }, 'patch');
          push(p, { t: 'connector', loss: cl, refl: cr, label: (pa.label || o.id + ' patch') }, 'patch');
          push(p + PATCH_PIGTAIL_M, { t: 'splice', loss: spliceVar(scn, o.id + '|pout', s, 0.03), label: o.id + ' pigtail' }, 'patch');
        }
      }
    }

    const sections = [];
    for (const r of faultRes) {
      for (const p of r.points) push(p.pos, p.el, 'fault');
      for (const sec of r.sections) sections.push(sec);
    }

    // Far end: the first structure that terminates this strand, else the last structure.
    let endIdx = L.structures.length - 1;
    for (let i = 1; i < L.structures.length - 1; i++) {
      const tm = scn.structures[i].terminate;
      if (tm && (tm.strands === 'all' || (Array.isArray(tm.strands) && tm.strands.indexOf(s) >= 0))) { endIdx = i; break; }
    }
    const endRaw = scn.structures[endIdx] || {};
    const isLast = endIdx === L.structures.length - 1;
    const end = (isLast ? endRaw.end : endRaw.terminate) || { refl: -14.7 };
    const endPos = isLast ? L.totalFiberM : L.structures[endIdx].pointFiberM;
    const farId = L.structures[endIdx].id;
    const rfar = replaceAt(farId, 'connector');
    // Drop anything physically past this strand's end.
    for (let k = pts.length - 1; k >= 0; k--) if (pts[k].pos >= endPos - 1e-6 && pts[k].role !== 'fdp') pts.splice(k, 1);
    const pon = end.pon && Array.isArray(end.pon.strands) && end.pon.strands.indexOf(s) >= 0 ? end.pon : null;
    if (pon) {
      push(endPos, farPonElement(scn, s, pon, rfar), 'far');
    } else {
      let refl = end.byStrand && end.byStrand[s] != null ? end.byStrand[s] : num(end.refl, -14.7);
      if (end.refl === null) refl = null;
      if (rfar && rfar.refl !== undefined) refl = rfar.refl;
      push(endPos, { t: 'end', refl, label: end.label || farId }, 'far');
    }
    const secs = sections.filter(x => x.a < endPos).map(x => ({ a: x.a, b: Math.min(x.b, endPos), extraAtt: x.extraAtt, label: x.label }));
    pts.sort((a, b) => (a.pos - b.pos) || (a.seq - b.seq));
    return { points: pts, sections: secs, typeSections: L.typeSections, endPos, endId: farId, endSpec: end, L };
  }

  function farPonElement(scn, s, pon, rfar) {
    const ratio = num(pon.ratio, 32);
    const populated = Math.max(1, Math.min(ratio, num(pon.populated, Math.round(ratio * 0.6))));
    const dmin = (pon.dropM && pon.dropM[0]) || 150, dmax = (pon.dropM && pon.dropM[1]) || 2500;
    const ontRefl = num(pon.ontRefl, -55);
    const rng = mulberry32(fnv(scn.id + '|pon|' + s));
    const branches = [];
    for (let k = 1; k < populated; k++) {
      const len = Math.round(dmin + (dmax - dmin) * rng());
      branches.push([{ t: 'fiber', len, type: 'G657A1', label: 'Dist leg ' + (k + 1) }, { t: 'end', refl: ontRefl, label: 'ONT' }]);
    }
    const el = {
      t: 'splitter', ratio, refl: rfar && rfar.refl != null ? rfar.refl : null,
      otherBranches: branches, label: (pon.label || 'Splitter 1:' + ratio),
      _branch0: [{ t: 'fiber', len: Math.round(dmin + (dmax - dmin) * rng()), type: 'G657A1', label: 'Dist leg 1' }, { t: 'end', refl: ontRefl, label: 'ONT' }]
    };
    if (pon.excess != null) el.excess = pon.excess;
    return el;
  }

  // Assemble engine elements from positioned points between [0, endPos].
  function assemble(points, sections, typeAt, endPos, bsAt) {
    const cuts = new Set([0, endPos]);
    for (const p of points) cuts.add(round(p.pos, 4));
    for (const sec of sections) { cuts.add(round(sec.a, 4)); cuts.add(round(sec.b, 4)); }
    const cutList = Array.from(cuts).filter(v => v >= 0 && v <= endPos).sort((a, b) => a - b);
    const els = [];
    let pi = 0;
    const pts = points.slice().sort((a, b) => (a.pos - b.pos) || (a.seq - b.seq));
    let ended = false;
    for (let ci = 0; ci < cutList.length && !ended; ci++) {
      const x = cutList[ci];
      while (pi < pts.length && round(pts[pi].pos, 4) <= x + 1e-9) {
        const el = pts[pi].el;
        if (el.t === 'splitter' && el._branch0) {
          const b0 = el._branch0;
          const clean = Object.assign({}, el); delete clean._branch0;
          els.push(clean);
          for (const e of b0) els.push(e);
          ended = true; break;
        }
        els.push(el);
        pi++;
        if (el.t === 'break' || el.t === 'end') { ended = true; break; }
      }
      if (ended) break;
      const nx = cutList[ci + 1];
      if (nx == null) break;
      const len = nx - x;
      if (len <= 1e-6) continue;
      const mid = (x + nx) / 2;
      const f = { t: 'fiber', len: round(len, 3), type: typeAt(mid) };
      if (bsAt) f.bs = bsAt(mid, f.type);
      let extra = null;
      for (const sec of sections) if (mid >= sec.a && mid <= sec.b) extra = sec.extraAtt;
      if (extra) f.extraAtt = extra;
      els.push(f);
    }
    // Merge consecutive plain fibers of same type (keeps the list tidy).
    const merged = [];
    for (const e of els) {
      const p = merged[merged.length - 1];
      const sameBs = (!p || !p.bs || !e.bs) ? (!(p && p.bs) && !e.bs) : p.bs[1550] === e.bs[1550] && p.bs[1310] === e.bs[1310];
      if (p && p.t === 'fiber' && e.t === 'fiber' && p.type === e.type && !p.extraAtt && !e.extraAtt && !p.label && !e.label && sameBs) {
        p.len = round(p.len + e.len, 3);
      } else merged.push(e);
    }
    return merged;
  }

  function bsAtFn(scn, s, reelSections, endPos, reverse) {
    return function (x, type) {
      const pos = reverse ? endPos - x : x;
      let r = reelSections[0].reel;
      for (const q of reelSections) if (pos >= q.at - 1e-9) r = q.reel;
      return bsFor(type, bsOffset(scn, r, s));
    };
  }

  function typeAtFn(typeSections, endPos, reverse) {
    return function (x) {
      const pos = reverse ? endPos - x : x;
      let t = typeSections[0].type;
      for (const ts of typeSections) if (pos >= ts.at - 1e-9) t = ts.type;
      return t;
    };
  }

  function buildLink(scn, strand, opts) {
    opts = opts || {};
    const s = Math.max(1, strand | 0);
    const launchM = num(opts.launchM, 0);
    const fwd = forwardEvents(scn, s);
    const endPos = fwd.endPos;
    const info = strandInfo(s, scn.cable && scn.cable.count);
    const head = launchM > 0
      ? [{ t: 'fiber', len: launchM, type: 'G652D', label: 'Launch cable' }]
      : [{ t: 'fiber', len: JUMPER_M, type: 'G652D', label: 'Test jumper' }];
    let els, traffic, broken = false;

    if (!opts.fromFarEnd) {
      const pts = fwd.points.slice();
      for (const p of pts) if (p.el.t === 'break') broken = true;
      const firstConn = pts.shift(); // FDP mated pair at 0
      const fdp = Object.assign({}, firstConn.el, { label: launchM > 0 ? 'Launch / FDP' : 'FDP' });
      const body = assemble(pts, fwd.sections, typeAtFn(fwd.typeSections, endPos, false), endPos, bsAtFn(scn, s, fwd.L.reelSections, endPos, false));
      els = head.concat([fdp], body);
      traffic = trafficOf(scn, s);
    } else {
      // Reverse: OTDR at the far structure. Far end connector becomes the first mated pair.
      const end = fwd.endSpec || {};
      const mated = end.mated || { loss: 0.2, refl: -55 };
      const farConn = { t: 'connector', loss: connVar(scn, 'FAR', s, num(mated.loss, 0.2)), refl: num(mated.refl, -55), label: launchM > 0 ? 'Launch / ' + fwd.endId : fwd.endId };
      const hut = scn.hut || {};
      const rev = [];
      for (const p of fwd.points) {
        if (p.role === 'far') continue;
        if (p.role === 'fdp') {
          const r = isLit(scn, s) ? num(hut.oltRefl, -40) : (hut.fdpOpenRefl === null ? null : num(hut.fdpOpenRefl, -14.7));
          rev.push({ pos: endPos, el: { t: 'end', refl: r, label: isLit(scn, s) ? 'FDP (OLT)' : 'FDP port (open)' }, seq: 1e9 });
          continue;
        }
        if (p.el.t === 'break') broken = true;
        rev.push({ pos: endPos - p.pos, el: p.el, seq: -(p.seq) });
      }
      const secs = fwd.sections.map(x => ({ a: endPos - x.b, b: endPos - x.a, extraAtt: x.extraAtt }));
      const body = assemble(rev, secs, typeAtFn(fwd.typeSections, endPos, true), endPos, bsAtFn(scn, s, fwd.L.reelSections, endPos, true));
      els = head.concat([farConn], body);
      traffic = broken ? [] : trafficOf(scn, s);
    }

    return {
      elements: els,
      traffic,
      meta: {
        scenario: scn.id, strand: s, label: 'Strand ' + s + ': ' + info.label,
        dir: opts.fromFarEnd ? 'B->A' : 'A->B', launchM, lit: isLit(scn, s), broken,
        fromFarEnd: !!opts.fromFarEnd, totalFiberM: endPos
      }
    };
  }

  // Display distance of a forward fiber position as the OTDR shows it.
  // opts: {lambda, ior (unit setting; default true n), launchM, fromFarEnd}
  function strandEnd(scn, s) {
    if (!s) return layout(scn).totalFiberM;
    return forwardEvents(scn, s).endPos;
  }

  function displayAt(scn, fiberM, opts) {
    opts = opts || {};
    const lambda = num(opts.lambda, 1550);
    const L = layout(scn);
    const endPos = strandEnd(scn, opts.strand);
    const launchM = num(opts.launchM, 0);
    const lead = launchM > 0 ? launchM : JUMPER_M;
    const ts = L.typeSections;
    const typeAt = (x) => { let t = ts[0].type; for (const q of ts) if (x >= q.at - 1e-9) t = q.type; return t; };
    // Optical path from FDP (or far end) to the point, integrating over type sections.
    let a = 0, b = fiberM;
    if (opts.fromFarEnd) { a = fiberM; b = endPos; }
    const bounds = [a, b];
    for (const q of ts) if (q.at > a && q.at < b) bounds.push(q.at);
    bounds.sort((u, v) => u - v);
    let opl = lead * groupIndex('G652D', lambda);
    for (let i = 0; i < bounds.length - 1; i++) {
      const m = (bounds[i] + bounds[i + 1]) / 2;
      opl += (bounds[i + 1] - bounds[i]) * groupIndex(typeAt(m), lambda);
    }
    const specN = groupIndex((scn.cable && scn.cable.fiberType) || 'G652D', lambda);
    const ior = num(opts.ior, specN);
    return opl / ior;
  }

  // Invert: an OTDR display distance -> physical location (what the player must do by hand).
  function locate(scn, displayM, opts) {
    opts = opts || {};
    const lambda = num(opts.lambda, 1550);
    const L = layout(scn);
    const launchM = num(opts.launchM, 0);
    const lead = launchM > 0 ? launchM : JUMPER_M;
    const nPlant = groupIndex((scn.cable && scn.cable.fiberType) || 'G652D', lambda);
    const ior = num(opts.ior, nPlant);
    const opl = displayM * ior - lead * groupIndex('G652D', lambda);
    let fiberFromStart = opl / nPlant;
    const fiberM = opts.fromFarEnd ? strandEnd(scn, opts.strand) - fiberFromStart : fiberFromStart;
    return Object.assign({ fiberM: round(fiberM, 2) }, locateFiber(scn, fiberM));
  }

  function locateFiber(scn, fiberM) {
    const L = layout(scn);
    const S = L.structures;
    if (fiberM <= L.ifcM) return { cableFt: 0, groundFt: 0, inside: true, spanFrom: S[0].id, spanTo: S[0].id, offsetFt: 0, where: 'inside plant' };
    const cab = (fiberM - L.ifcM) / FT / (1 + L.efl);
    for (let i = 0; i < S.length; i++) {
      const o = S[i];
      if (cab >= o.cableInFt - 1e-6 && cab <= o.cableOutFt + 1e-6) {
        return { cableFt: round(cab, 1), groundFt: o.groundFt, spanFrom: o.id, spanTo: o.id, offsetFt: 0, where: 'at ' + o.id + ' (slack/riser/coil)' };
      }
      const n = S[i + 1];
      if (n && cab > o.cableOutFt && cab < n.cableInFt) {
        const f = n.spanFt / (n.spanCableFt || 1);
        const off = (cab - o.cableOutFt) * f;
        return { cableFt: round(cab, 1), groundFt: round(o.groundFt + off, 1), spanFrom: o.id, spanTo: n.id, offsetFt: round(off, 1), where: o.id + ' to ' + n.id };
      }
    }
    const lst = S[S.length - 1];
    return { cableFt: round(cab, 1), groundFt: lst.groundFt, spanFrom: lst.id, spanTo: null, offsetFt: 0, where: 'past ' + lst.id };
  }

  // --------------------------------------------------------------- truth, map
  function pointAtGround(scn, groundFt) {
    const L = layout(scn);
    const S = L.structures;
    const g = Math.max(0, Math.min(L.totalGroundFt, num(groundFt, 0)));
    const p = pointOnPath(L.roadPath, arcTable(L.roadPath), L.groundToArc(g));
    let k = 0;
    for (let i = 0; i < S.length; i++) if (S[i].groundFt <= g + 1e-9) k = i;
    const from = S[k], to = S[k + 1] || null;
    return { x: round(p[0], 1), y: round(p[1], 1), spanFrom: from.id, spanTo: to ? to.id : null, offsetFt: round(g - from.groundFt, 1), groundFt: g };
  }

  function faultTruth(scn) {
    const L = layout(scn);
    const count = (scn.cable && scn.cable.count) || 144;
    const out = [];
    for (const f of (scn.faults || [])) {
      let r;
      const i = structIndex(scn, f.at);
      const st = L.structures[i];
      const atStructure = f.type === 'connector' || f.type === 'splice';
      if (f.type === 'connector') {
        const fm = i === 0 ? 0 : (st.patch ? st.pointFiberM : (i === L.structures.length - 1 ? L.totalFiberM : st.pointFiberM));
        r = { groundFt: st.groundFt, cableFt: i === 0 ? 0 : st.pointCableFt, fiberM: fm, spanFrom: st.id, spanTo: st.id, offsetFt: 0 };
      } else if (f.type === 'splice') {
        r = { groundFt: st.groundFt, cableFt: st.pointCableFt, fiberM: st.pointFiberM, spanFrom: st.id, spanTo: st.id, offsetFt: 0 };
      } else {
        const b = fiberAtOffset(scn, f.at, f.offsetFt, { inSlack: f.inSlack, slackFrac: f.slackFrac });
        const pg = pointAtGround(scn, b.groundFt);
        r = { groundFt: b.groundFt, cableFt: round(b.cableFt, 1), fiberM: round(b.fiberM, 2), spanFrom: f.inSlack ? st.id : pg.spanFrom, spanTo: f.inSlack ? st.id : pg.spanTo, offsetFt: f.inSlack ? 0 : round(b.groundFt - L.structures[structIndex(scn, pg.spanFrom)].groundFt, 1) };
        if (f.type === 'multi') {
          const perFt = (1 + L.efl) * FT * spanFactor(L, b.idx);
          const evs = (f.params && f.params.events) || [];
          r.events = evs.map(e => ({ dFt: num(e.dFt, 0), fiberM: round(b.fiberM + num(e.dFt, 0) * perFt, 2), groundFt: round(b.groundFt + num(e.dFt, 0), 1) }));
        }
      }
      // Strands the fault physically reaches (a strand that terminates before it never sees it).
      const strands = [];
      for (let s = 1; s <= count; s++) if (faultAffects(scn, f, s) && strandEnd(scn, s) >= r.fiberM - 0.01) strands.push(s);
      const pg = pointAtGround(scn, r.groundFt);
      out.push(Object.assign({ id: f.id, type: f.type, at: f.at, strands, primary: f.primary !== false, atStructure, inSlack: !!f.inSlack }, r, { x: pg.x, y: pg.y }));
    }
    return out;
  }

  // -------------------------------------------------------------------- judge
  function pickVerdict(scn, key, list) { return list[Math.floor(rnd(scn.id + '|' + key) * list.length) % list.length]; }

  function judge(scn, pick) {
    const L = layout(scn);
    const S = L.structures;
    const truths = faultTruth(scn).filter(t => t.primary);
    if (!truths.length || !pick) return { hit: false, errorFt: null, verdict: 'No fault on record.', walkFt: 0 };
    const idxOf = (id) => structIndex(scn, id);
    let best = null;
    for (const t of truths) {
      const r = judgeOne(scn, L, S, t, pick, idxOf);
      if (!best || (r.hit && !best.hit) || (r.hit === best.hit && r.errorFt < best.errorFt)) best = r;
    }
    return best;
  }

  function judgeOne(scn, L, S, t, pick, idxOf) {
    const gF = t.groundFt;
    const kF = (() => { if (t.atStructure) return idxOf(t.spanFrom); let k = 0; for (let i = 0; i < S.length; i++) if (S[i].groundFt <= gF + 1e-9) k = i; return k; })();
    let hit = false, errorFt = 0, walkFt = 0, where = '', startId = null;
    const nearPole = (k) => S[k] && Math.abs(S[k].groundFt - gF) <= AT_POLE_FT;

    if (pick.structure != null) {
      const j = idxOf(pick.structure);
      if (j < 0) return { hit: false, errorFt: null, verdict: 'Crew cannot find ' + pick.structure + ' on the as-built.', walkFt: 0 };
      const gj = S[j].groundFt;
      errorFt = Math.abs(gj - gF);
      startId = S[j].id;
      if (t.atStructure) {
        hit = j === kF;
      } else {
        const adjacent = (j === kF || j === kF + 1);
        const reach = (j === kF - 1 && nearPole(kF)) || (j === kF + 2 && nearPole(kF + 1));
        hit = errorFt <= HIT_FT && (adjacent || reach);
      }
      walkFt = hit ? errorFt : walkedAround(S, j);
      where = S[j].id;
    } else if (pick.span) {
      let a = idxOf(pick.span[0]), b = idxOf(pick.span[1]);
      if (a < 0 || b < 0) return { hit: false, errorFt: null, verdict: 'That span is not on the as-built.', walkFt: 0 };
      if (a > b) { const x = a; a = b; b = x; }
      const ga = S[a].groundFt, gb = S[b].groundFt;
      if (t.atStructure) {
        hit = (kF === a || kF === b) && (gb - ga) <= 600;
        errorFt = Math.min(Math.abs(ga - gF), Math.abs(gb - gF));
        if (gF >= ga && gF <= gb) errorFt = hit ? 0 : errorFt;
      } else {
        const inside = gF >= ga - AT_POLE_FT && gF <= gb + AT_POLE_FT;
        hit = inside && (gb - ga) <= 600;
        errorFt = gF < ga ? ga - gF : (gF > gb ? gF - gb : 0);
      }
      walkFt = hit ? Math.min(Math.abs(gF - ga), Math.abs(gb - gF)) : (gb - ga);
      startId = Math.abs(gF - ga) <= Math.abs(gb - gF) ? S[a].id : S[b].id;
      where = S[a].id + ' to ' + S[b].id;
    } else if (pick.groundFt != null) {
      const g = num(pick.groundFt, 0);
      errorFt = Math.abs(g - gF);
      const pg = pointAtGround(scn, g);
      const a = idxOf(pg.spanFrom), b = pg.spanTo ? idxOf(pg.spanTo) : a;
      if (t.atStructure) {
        hit = errorFt <= 100 || (kF === a && Math.abs(S[a].groundFt - g) <= 100) || (kF === b && Math.abs(S[b].groundFt - g) <= 100);
      } else {
        hit = errorFt <= HIT_FT || (gF >= S[a].groundFt - AT_POLE_FT && gF <= S[b].groundFt + AT_POLE_FT);
      }
      walkFt = hit ? errorFt : 2 * HIT_FT;
      startId = pg.spanFrom;
      where = pg.spanTo ? pg.spanFrom + ' to ' + pg.spanTo : pg.spanFrom;
    } else {
      return { hit: false, errorFt: null, verdict: 'No location given.', walkFt: 0 };
    }

    errorFt = round(errorFt, 0);
    walkFt = round(walkFt, 0);
    const verdict = hit ? hitVerdict(scn, t, S, kF, startId, walkFt) : missVerdict(scn, t, S, where, errorFt, pick);
    return { hit, errorFt, walkFt, verdict, faultId: t.id };
  }

  function walkedAround(S, j) {
    const a = S[j - 1] ? S[j].groundFt - S[j - 1].groundFt : 0;
    const b = S[j + 1] ? S[j + 1].groundFt - S[j].groundFt : 0;
    return a + b;
  }

  function hitVerdict(scn, t, S, kF, startId, walkFt) {
    const st = S[kF];
    if (t.atStructure) {
      if (kF === 0) return pickVerdict(scn, 'hh', ['Right call. It was in the hut the whole time.', 'Good read. Problem was on the FDP, not in the plant.']);
      if (t.type === 'splice') return 'Right case. Splicer has ' + ((st.splice && st.splice.id) || st.id) + ' open on ' + st.id + ' and found it in the tray.';
      if (t.type === 'connector') return 'Right cabinet. Crew opened ' + st.id + ' and found it on the patch panel.';
      return 'Right spot. It was at ' + st.id + '.';
    }
    if (walkFt <= 40) return pickVerdict(scn, 'h0', ['Dead on. Crew pulled up and they are looking right at it.', 'Nailed it. Truck is parked under it.']);
    if (walkFt <= 120) return 'Good shot. Crew walked ' + walkFt + ' ft from ' + startId + ' and found it.';
    return 'Close enough. Crew set up at ' + startId + ' and walked ' + walkFt + ' ft to find it.';
  }

  function missVerdict(scn, t, S, where, errorFt, pick) {
    const idx = (id) => structIndex(scn, id);
    let picked = [];
    if (pick.structure != null) picked = [S[idx(pick.structure)]];
    else if (pick.span) picked = [S[idx(pick.span[0])], S[idx(pick.span[1])]];
    picked = picked.filter(Boolean);
    const fIdx = idx(t.spanFrom);
    if (t.atStructure && fIdx === 0) {
      return pickVerdict(scn, 'mh', ['Crew rode the line from ' + S[1].id + ' out. Plant is clean, nothing on the strand. They want you to look closer to home.',
        'Walked ' + where + ' both ways. Nothing wrong out here. Check your own end.']);
    }
    const encl = picked.find(o => o.kind !== 'pole');
    if (pick.structure != null && encl) {
      if (encl.kind === 'hut') return 'Hut side is clean. Jumpers scoped, FDP port reads fine. The problem is out in the plant.';
      return 'Opened ' + encl.id + '. Everything in there is seated and clean, nothing to fix. It is not in the ' + (encl.kind === 'handhole' ? 'handhole.' : 'cabinet.');
    }
    if (t.atStructure && t.type === 'splice') {
      const withCase = picked.find(o => o.splice);
      if (withCase) return 'Splicer opened ' + withCase.splice.id + ' on ' + withCase.id + '. Trays are dressed, fibers are not pinched, nothing to fix in there. Wrong case.';
      return 'Crew is at ' + where + '. No splice case there and the cable looks fine from the bucket.';
    }
    if (errorFt > 5000) return 'Crew is at ' + where + ' and there is nothing wrong within a mile of them. That shot is way off.';
    if (errorFt > 1500) return 'Line looks clean from ' + where + ' both ways. Crew drove a quarter mile each direction and found nothing.';
    return pickVerdict(scn, 'm' + errorFt, [
      'Line looks clean from ' + where + ' both ways. Strand is tight, nothing on the ground.',
      'Walked ' + where + ' and a span each side. Jacket looks fine. Give them a better number.',
      'Nothing at ' + where + '. Crew is standing by for another shot.'
    ]);
  }

  function driveMinutes(scn, fromGroundFt, toGroundFt) {
    const mph = num(scn && scn.roadMph, 35);
    const miles = Math.abs(num(toGroundFt, 0) - num(fromGroundFt, 0)) / 5280;
    return round(6 + miles / mph * 60, 1);
  }

  const BSRoute = {
    VERSION: '1.0',
    FT_TO_M: FT,
    layout, buildLink, faultTruth, pointAtGround, judge, driveMinutes, strandInfo,
    // additions
    displayAt, locate, locateFiber, strandEnd, smooth, groupIndex, isLit, trafficOf, bsOffset,
    _rnd: rnd, _atLambda: atLambda
  };

  globalThis.BSRoute = BSRoute;
  if (typeof module !== 'undefined' && module.exports) module.exports = BSRoute;
})();
