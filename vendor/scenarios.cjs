/* BACKSCATTER scenarios: eight fault hunts on Maine pole lines for Northline Fiber (fictional).
 * globalThis.BS_SCENARIOS = [...]. Schema: SPEC section 4.3. Owner: scenario agent.
 * Pole lines are expanded deterministically by build() below so the as-built reads like a real one:
 * uneven spans, snowshoe slack every 1,000 to 2,500 ft, splice cases at reel ends, marks restarting per reel.
 */
'use strict';
(function () {
  // ---------------------------------------------------------------- builder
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
  const pick = (R, r) => Array.isArray(r) ? r[0] + (r[1] - r[0]) * R() : r;

  // def: { seed, segs:[{poles, span:[lo,hi], prefix?} | {s:{...}}], set:{id:{...}}, inserts:[{after, frac, s}],
  //        auto:{ slackEveryFt:[lo,hi], slackFt, reelFt:[lo,hi], coilFt, descFrac, stopAtFt }, firstReel:{id,markStart,markDir},
  //        marksEvery }
  function build(def) {
    const R = mulberry32(fnv(def.seed));
    const S = [];
    let n = def.start || 1;
    for (const seg of def.segs) {
      if (seg.s) {
        S.push(Object.assign({ kind: 'pole' }, seg.s));
        const m = /^P-(\d+)$/.exec(seg.s.id);
        if (m) n = (+m[1]) + 1;
        continue;
      }
      const pref = seg.prefix || 'P-';
      for (let k = 0; k < seg.poles; k++) {
        const u = (R() + R()) / 2;
        S.push({ id: pref + n, kind: 'pole', spanFt: Math.round(seg.span[0] + (seg.span[1] - seg.span[0]) * u) });
        n++;
      }
    }
    for (const ins of (def.inserts || [])) {
      const i = S.findIndex(x => x.id === ins.after);
      const nx = S[i + 1];
      const a = Math.round(nx.spanFt * ins.frac);
      S.splice(i + 1, 0, Object.assign({ kind: 'pole' }, ins.s, { spanFt: a }));
      nx.spanFt -= a;
    }
    const setIds = new Set(Object.keys(def.set || {}));
    for (const st of S) if (def.set && def.set[st.id]) Object.assign(st, def.set[st.id]);

    const reels = [Object.assign({}, def.firstReel)];
    const known = new Set([def.firstReel.id]);
    for (const st of S) {
      if (st.splice && st.splice.reelAfter && !known.has(st.splice.reelAfter)) {
        known.add(st.splice.reelAfter);
        reels.push({ id: st.splice.reelAfter, markStart: st.splice.markStart, markDir: st.splice.markDir || 1 });
      }
    }
    const A = def.auto;
    let total = 0;
    for (const st of S) total += st.spanFt || 0;
    if (A) {
      let reelAcc = 0, slackAcc = 0, g = 0;
      let reelT = pick(R, A.reelFt), slackT = pick(R, A.slackEveryFt), reelNo = 2;
      while (known.has('R-' + reelNo)) reelNo++;
      for (let i = 0; i < S.length; i++) {
        const st = S[i], pv = S[i - 1];
        g += st.spanFt || 0;
        const ug = st.kind !== 'pole' || st.underground || st.bridge || (pv && pv.kind !== 'pole');
        reelAcc += (st.spanFt || 0) * (ug ? 1 : 1.005) + (st.riserFt || 0) + (st.slackFt || 0);
        slackAcc += st.spanFt || 0;
        if (st.splice) {
          reelAcc = st.splice.coilFt || 0; slackAcc = 0; reelT = pick(R, A.reelFt);
          if (st.splice.reelAfter && !known.has(st.splice.reelAfter)) {
            known.add(st.splice.reelAfter);
            reels.push({ id: st.splice.reelAfter, markStart: st.splice.markStart, markDir: st.splice.markDir || 1 });
          }
          continue;
        }
        if (st.slackFt) { slackAcc = 0; continue; }
        const nextNonPole = S[i + 1] && S[i + 1].kind !== 'pole';
        const ok = st.kind === 'pole' && !st.riserFt && !setIds.has(st.id) && !st.noAuto && !nextNonPole;
        if (!ok) continue;
        if (reelAcc >= reelT && g < total - (A.stopAtFt || 2500)) {
          while (known.has('R-' + reelNo)) reelNo++;
          const id = 'R-' + reelNo++;
          const dir = R() < (A.descFrac || 0) ? -1 : 1;
          const ms = dir > 0 ? 100 * Math.round(10 + R() * 240) + Math.round(R() * 99) : 100 * Math.round(reelT / 100 + 40 + R() * 120) + Math.round(R() * 99);
          known.add(id);
          st.splice = { id: 'SC-' + st.id.replace(/^P-/, ''), coilFt: A.coilFt || 60, loss: A.spliceLoss || 0.03, reelAfter: id, markStart: ms, markDir: dir };
          reels.push({ id, markStart: ms, markDir: dir });
          reelAcc = st.splice.coilFt; slackAcc = 0; reelT = pick(R, A.reelFt);
        } else if (slackAcc >= slackT) {
          st.slackFt = A.slackFt || 100;
          reelAcc += st.slackFt;
          slackAcc = 0; slackT = pick(R, A.slackEveryFt);
        }
      }
    }
    const every = def.marksEvery || 10;
    const marks = [];
    for (let i = 0; i < S.length; i++) {
      const st = S[i];
      const m = /^P-(\d+)$/.exec(st.id);
      if (i === 0 || st.kind !== 'pole' || st.slackFt || st.splice || st.riserFt || (m && (+m[1]) % every === 0) || i === S.length - 1) marks.push(st.id);
    }
    return { structures: S, reels, marksShownAt: marks };
  }

  function strandMap(pairs) { const o = {}; for (const [a, b, t] of pairs) for (let i = a; i <= b; i++) o[i] = t.replace('#', String(i)); return o; }
  const range = (a, b) => { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; };

  const S = [];

  // ======================================================= 1. FIRST LIGHT
  (function () {
    const B = build({
      seed: 'first-light', marksEvery: 5,
      firstReel: { id: 'R-1', markStart: 3120, markDir: 1 },
      segs: [
        { s: { id: 'BLF-HUT', kind: 'hut', label: 'Belfast hut' } },
        { s: { id: 'P-1', spanFt: 165, riserFt: 30 } },
        { poles: 26, span: [115, 175] },
        { s: { id: 'P-28', spanFt: 150, riserFt: 30 } },
        { s: { id: 'HH-1', kind: 'handhole', spanFt: 55, slackFt: 50, label: 'HH-1 (bridge, west)' } },
        { s: { id: 'HH-2', kind: 'handhole', spanFt: 905, slackFt: 50, bridge: true, label: 'HH-2 (bridge, east)' } },
        { s: { id: 'P-29', spanFt: 70, riserFt: 30 } },
        { poles: 22, span: [140, 205] },
        { s: { id: 'P-52', spanFt: 170, riserFt: 30 } },
        { s: { id: 'FDH-EB', kind: 'cabinet', spanFt: 85, slackFt: 40, label: 'FDH-EB (East Belfast)' } }
      ],
      set: {
        'P-9': { slackFt: 100 }, 'P-19': { slackFt: 100 },
        'P-40': { splice: { id: 'SC-40', coilFt: 60, loss: 0.03, reelAfter: 'R-2', markStart: 11873, markDir: 1 } },
        'P-47': { slackFt: 100 }
      }
    });
    const last = B.structures[B.structures.length - 1];
    last.end = {
      refl: -58, label: 'FDH-EB feeder panel (SC/APC, capped)',
      pon: { strands: range(1, 6), ratio: 32, populated: 30, dropM: [260, 2300], ontRefl: -55, label: 'FDH-EB splitter 1:32' }
    };
    S.push({
      id: 'first-light', title: 'First Light', town: 'Belfast', county: 'Waldo',
      difficulty: 1, order: 1,
      when: 'Mon Oct 6, 07:10', weather: '41°F, clear, light NW wind',
      teaches: ['launch cable', 'front-panel dead zone', 'dirty connector', 'reflective event'],
      ticket: {
        number: 'INC-25031', priority: 'P3', opened: '06:52', source: 'NOC',
        summary: 'Low RX / ONT flaps: BLF-OLT1 PON 1/1/4, 38 subs (FDH-EB, East Belfast)',
        body: [
          'BLF-OLT1 1/1/4 (FDH-EB). 38 ONTs, all ranged.',
          'ONT RX avg -27.6 dBm, baseline -25.9 on 10/03. 5 ONTs flapping since 16:20 Sun, worst -28.9.',
          'OLT TX on 1/1/4 normal, +3.1 dBm. 1/1/1-1/1/3, 1/1/5, 1/1/6 (same FDH) normal.',
          'Slot 1 card swap CHG-4471 Sun 15:40-16:05, jumpers on 1/1/1 thru 1/1/8 moved.',
          'Subs notified. OK to take 1/1/4 down for testing, call NOC before you pull it.',
          'overnight NOC, J.P.'
        ].join('\n'),
        customers: 38
      },
      briefing: 'East Belfast subs on 1/1/4 have been running low light since yesterday\'s card swap. Nothing reported outside, no trucks near the plant. NOC cleared you to pull the 1/1/4 jumper at the FDP and shoot the feeder. The 1 km launch cable is in the truck.',
      hut: { id: 'BLF-HUT', name: 'Belfast hut', ifcFt: 95, entranceSplice: { loss: 0.04, coilFt: 40 }, fdp: { loss: 0.15, refl: -55 } },
      cable: {
        name: 'F1 48ct loose tube, lashed', count: 48, fiberType: 'G652D', efl: 0.012, sag: 0.0012,
        spec: '48F (4 x 12) SZ-stranded loose tube, G.652.D. Helix factor 1.2% (fiber length over sheath length). IOR 1.4676 @1310, 1.4682 @1550. Sequential ft marks, tolerance +/-1% of length. Aerial allowance 0.12% (sag).'
      },
      strands: {
        lit: [1, 2, 3, 5, 6], traffic: [1270, 1310, 1490, 1577], inServiceOk: [1, 2, 3, 5, 6],
        notes: 'Tube 1 (Blue): 1-6 PON feeders to FDH-EB (BLF-OLT1 1/1/1 to 1/1/6). 1/1/4 is down for testing. 7-12 spare. Tubes 2-4 spare.',
        assign: Object.assign(strandMap([[1, 6, 'PON 1/1/# feeder, FDH-EB'], [7, 48, 'Spare']]), { 4: 'PON 1/1/4 feeder, FDH-EB (down for test)' })
      },
      launchCableM: 1000, roadMph: 25,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{ id: 'F1', type: 'connector', at: 'BLF-HUT', offsetFt: 0, strands: [4], params: { loss: 1.35, refl: -37 }, label: 'Dirty FDP port' }],
      map: {
        w: 1000, h: 620,
        road: [[120, 360], [200, 348], [290, 330], [380, 312], [470, 300], [530, 296], [574, 294], [626, 291], [690, 282], [760, 262], [830, 238], [880, 222], [915, 214]],
        anchors: { 'HH-1': 6, 'HH-2': 7 },
        otherRoads: [
          { name: 'Rt 3', pts: [[0, 392], [60, 376], [120, 360]] },
          { name: 'US-1 south', pts: [[380, 312], [392, 380], [410, 450], [430, 540], [440, 620]] },
          { name: 'Main St', pts: [[470, 300], [492, 350], [520, 410], [548, 460]] },
          { name: 'US-1 north', pts: [[915, 214], [960, 202], [1000, 190]] }
        ],
        water: [
          { name: 'Belfast Bay', pts: [[560, 620], [578, 548], [606, 500], [648, 470], [700, 452], [790, 440], [900, 430], [1000, 424], [1000, 620]] },
          { name: 'Passagassawakeag River', pts: [[606, 500], [596, 440], [588, 380], [584, 320], [588, 260], [598, 200], [604, 140], [604, 60], [626, 60], [628, 140], [622, 200], [612, 262], [610, 320], [616, 380], [630, 440], [648, 470]] }
        ],
        labels: [
          { x: 470, y: 380, text: 'Belfast', kind: 'town' },
          { x: 760, y: 320, text: 'East Belfast', kind: 'town' },
          { x: 820, y: 530, text: 'Belfast Bay', kind: 'water' },
          { x: 640, y: 150, text: 'Passagassawakeag River', kind: 'water' },
          { x: 70, y: 400, text: 'Rt 3', kind: 'road' },
          { x: 700, y: 262, text: 'US-1', kind: 'road' },
          { x: 590, y: 310, text: 'US-1 bridge', kind: 'landmark' }
        ]
      },
      hints: [
        "The OTDR can't measure the connector it's plugged into. That one sits inside the front-panel dead zone. What's in the truck for that?",
        "Put the 1 km launch cable on and look at the event right at the end of it. A clean mated UPC pair at an FDP reads 0.15 to 0.3 dB and -50 dB or better. Check a dark spare in the same tube for comparison.",
        "The launch event at 1000.0 m minus the 1000 m launch is 0 m: that's the FDP port itself, and 1.32 dB at -37 dB is dirt. A dark spare in the same tube reads about 0.2 dB there. Send it to the hut: clean and scope both sides."
      ],
      found: { art: 'connector', text: "Scoped the FDP port for 1/1/4: the pigtail end face in the bulkhead has a smear of grime right across the core, and the OLT jumper that came off it matches. Whoever moved jumpers on the card swap plugged them back in without cleaning or scoping. Cleaned both sides, scoped clean, re-shot: about 0.2 dB on the launch event, and all 38 ONTs are back near -25.9." },
      debrief: [
        "Signature: a reflective event at the end of the launch cable with 1.32 dB of loss and -37 dB reflectance. A clean, fully mated UPC pair at an FDP reads 0.15 to 0.3 dB and better than -50 dB; a dark spare in the same tube reads 0.20 dB. High loss plus high reflectance at a connector is contamination or damage on an end face, not a fiber problem.",
        "Why the launch cable matters: without it the FDP port is only the 2 m test jumper away from the OTDR, inside the front-panel dead zone where the receiver is still recovering from its own connector. The trace just starts about 1.1 dB low and the front event reads about -39 dB instead of -49. No event in the table, no way to put a number on it. With 1000 m of launch fiber in front of it, the FDP connection becomes an ordinary event with clean backscatter on both sides, and you can measure it.",
        "Distance math: 1000.0 m on the display minus the 1000 m launch leaves 0 m. That's the FDP port. Everything behind it is normal: 95 ft of IFC (29 m) to the entrance splice at 1029 m, about 3.05 km of OSP to FDH-EB, and SC-40 at 3,337 m reading 0.07 dB from the hut. That splice is really about 0.02 dB; the rest is the backscatter difference between reels R-1 and R-2, which is why a one-way splice number needs the other direction before you write anybody up.",
        "The 1:32 splitter at 4,080 m steps down about 9.7 dB at 1310 and 9.6 dB at 1550, not the 17 dB insertion loss, because the backscatter from 30 lit legs adds back on top. Past it the trace is close to the noise at this pulse and averaging, which is fine: nothing out there is your problem today.",
        "Settings that worked: 30 ns (about 3 m of pulse) so the launch event is crisp, 10 km range, 15 s is plenty at 4 km, both 1310 and 1550. The loss is the same at both wavelengths (1.32 and 1.32 dB), which is what dirt does. A bend would be several times worse at 1550.",
        "The fix is the habit: inspect before you connect, every time. Scope the bulkhead side and the jumper, clean, scope again. A card swap that moves eight jumpers without a scope is eight chances at this ticket."
      ].join('\n\n'),
      ideal: { lambdas: [1310, 1550], pulseNs: 30, rangeM: 10000, avgSec: 15, launch: true, strand: 4 },
      farEndShot: false
    });
  })();

  // ======================================================= 2. PLOWED UNDER
  (function () {
    const B = build({
      seed: 'plowed-under', marksEvery: 10,
      firstReel: { id: 'R-1', markStart: 10232, markDir: 1 },
      segs: [
        { s: { id: 'GLD-HUT', kind: 'hut', label: 'Gouldsboro hut' } },
        { s: { id: 'P-1', spanFt: 185, riserFt: 35 } },
        { poles: 36, span: [165, 235] },
        { s: { id: 'P-38', spanFt: 190, riserFt: 30 } },
        { s: { id: 'HH-1', kind: 'handhole', spanFt: 45, slackFt: 40, label: 'HH-1 (Rt 186 crossing, west)' } },
        { s: { id: 'HH-2', kind: 'handhole', spanFt: 95, slackFt: 40, label: 'HH-2 (Rt 186 crossing, east)' } },
        { s: { id: 'P-39', spanFt: 40, riserFt: 30 } },
        { poles: 95, span: [160, 240] },
        { s: { id: 'P-135', spanFt: 175, riserFt: 30 } },
        { s: { id: 'FDH-PH', kind: 'cabinet', spanFt: 110, slackFt: 40, label: 'FDH-PH (Prospect Harbor)' } }
      ],
      inserts: [{ after: 'P-27', frac: 0.55, s: { id: 'P-27A', note: 'Mid-span pole set 2019, driveway clearance' } }],
      auto: { slackEveryFt: [1500, 2300], slackFt: 100, reelFt: [11000, 13500], coilFt: 60, descFrac: 0.34 }
    });
    B.structures[B.structures.length - 1].end = {
      refl: -58, label: 'FDH-PH feeder panel (SC/APC, capped)',
      pon: { strands: range(1, 6), ratio: 32, populated: 26, dropM: [300, 3200], ontRefl: -55, label: 'FDH-PH splitter 1:32' }
    };
    S.push({
      id: 'plowed-under', title: 'Plowed Under', town: 'Gouldsboro', county: 'Hancock',
      difficulty: 2, order: 2,
      when: 'Tue Jan 14, 04:40', weather: '9°F, NW 25 gusting 40, blowing snow',
      teaches: ['non-reflective break', 'slack loops', 'risers and UG footage', 'EFL', 'footage markers'],
      ticket: {
        number: 'INC-24117', priority: 'P1', opened: '04:12', source: 'NOC',
        summary: 'LOS: 212 subs, GLD-OLT1 PON 1/1/3-1/1/8 (FDH-PH, Prospect Harbor)',
        body: [
          '04:07:31 LOS GLD-OLT1 1/1/3 1/1/4 1/1/5 1/1/6 1/1/7 1/1/8, all six inside 2 sec. 212 ONTs dark.',
          'Dying gasp from 3 of 212. Rest just went dark.',
          '1/1/1-1/1/2 (village, different cable) up and clean.',
          'Power co outage map shows 61 out on Rt 186 south of the village since 04:05.',
          'Prospect Harbor fire station is on 1/1/6. Their chief already called.',
          'Paged on-call 04:14.'
        ].join('\n'),
        customers: 212
      },
      briefing: 'Plow wing took a pole on 186 somewhere south of the village and the power\'s down out there too. Six PONs dark, 212 subs, and the Prospect Harbor fire station is one of them. Get me a pole number before I send a crew out in this.',
      hut: { id: 'GLD-HUT', name: 'Gouldsboro hut', ifcFt: 140, entranceSplice: { loss: 0.04, coilFt: 50 } },
      cable: {
        name: 'F2 144ct loose tube ADSS', count: 144, fiberType: 'G652D', efl: 0.016, sag: 0.002,
        spec: '144F (12 x 12) ADSS, SZ-stranded loose tube, G.652.D. Helix factor 1.6% (fiber length over sheath length). IOR 1.4676 @1310, 1.4682 @1550. Sequential ft marks, restart per reel, tolerance +/-1% of length. Aerial allowance 0.2% (ADSS sag).'
      },
      strands: {
        lit: [], traffic: [1270, 1310, 1490, 1577], inServiceOk: [],
        notes: 'Tube 1 (Blue): 1-6 PON feeders to FDH-PH (GLD-OLT1 1/1/3 to 1/1/8). 7-12 spare. Tube 2: 13-14 reserved Corea tower. Tubes 3-12 spare.',
        assign: Object.assign(strandMap([[1, 6, 'PON feeder, FDH-PH'], [7, 144, 'Spare']]), { 1: 'PON 1/1/3 feeder, FDH-PH', 2: 'PON 1/1/4 feeder, FDH-PH', 3: 'PON 1/1/5 feeder, FDH-PH', 4: 'PON 1/1/6 feeder, FDH-PH', 5: 'PON 1/1/7 feeder, FDH-PH', 6: 'PON 1/1/8 feeder, FDH-PH', 13: 'Reserved, Corea tower', 14: 'Reserved, Corea tower' })
      },
      launchCableM: 1000, roadMph: 30,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{ id: 'F1', type: 'break', at: 'P-96', offsetFt: 22, strands: 'all', params: { refl: null }, perStrand: { 5: { refl: -47 }, 17: { refl: -41 }, 30: { refl: -52 } }, label: 'Cable break' }],
      map: {
        w: 1000, h: 620,
        road: [[452, 52], [455, 110], [448, 170], [462, 230], [478, 292], [470, 350], [488, 410], [512, 462], [530, 512], [548, 548]],
        otherRoads: [
          { name: 'US-1', pts: [[0, 40], [160, 46], [300, 50], [452, 52], [640, 40], [820, 22], [1000, 16]] },
          { name: 'Rt 186 (west leg)', pts: [[170, 46], [190, 140], [205, 250], [218, 360], [226, 470], [250, 540], [320, 572], [400, 578], [470, 566], [548, 548]] },
          { name: 'Rt 195 (Corea Rd)', pts: [[548, 548], [610, 540], [680, 520], [740, 500]] },
          { name: 'Rt 186', pts: [[548, 548], [590, 590], [610, 620]] }
        ],
        water: [
          { name: 'Gouldsboro Bay', pts: [[640, 130], [700, 150], [760, 210], [800, 300], [790, 400], [760, 470], [700, 500], [650, 480], [620, 420], [610, 330], [600, 230], [612, 170]] },
          { name: 'Prospect Harbor', pts: [[560, 592], [590, 566], [640, 560], [680, 574], [700, 620], [560, 620]] },
          { name: 'Frenchman Bay', pts: [[0, 280], [60, 300], [110, 360], [130, 460], [110, 560], [80, 620], [0, 620]] },
          { name: 'Jones Pond', pts: [[250, 90], [290, 84], [320, 100], [310, 130], [270, 134], [246, 116]] }
        ],
        labels: [
          { x: 470, y: 30, text: 'Gouldsboro', kind: 'town' },
          { x: 150, y: 28, text: 'West Gouldsboro', kind: 'town' },
          { x: 530, y: 300, text: 'South Gouldsboro', kind: 'town' },
          { x: 515, y: 580, text: 'Prospect Harbor', kind: 'town' },
          { x: 750, y: 520, text: 'Corea', kind: 'town' },
          { x: 400, y: 600, text: 'Birch Harbor', kind: 'town' },
          { x: 250, y: 600, text: 'Winter Harbor', kind: 'town' },
          { x: 705, y: 320, text: 'Gouldsboro Bay', kind: 'water' },
          { x: 60, y: 440, text: 'Frenchman Bay', kind: 'water' },
          { x: 440, y: 200, text: 'Rt 186', kind: 'road' },
          { x: 820, y: 40, text: 'US-1', kind: 'road' }
        ]
      },
      hints: [
        "No spike at the end means a shattered, non-reflective break. The OTDR marks it where the backscatter starts to fall, not where it hits the noise.",
        "The display is fiber from the OTDR, not road. Take off the launch and the IFC, then divide by 1.016 for the helix factor (fiber runs 1.6% longer than the sheath in this cable), and you have sheath feet from the entrance splice. That cable includes risers, handhole coils, snowshoes and splice coils that are not ground distance. The jacket marks do that bookkeeping for you.",
        "7,388 m minus 1000 launch minus 42.7 m of IFC is 6,345 m, which is 20,817 ft of fiber and 20,490 ft of cable. Reel R-1 used 11,732 ft (10,232 to 21,964 at SC-55), so you're 8,757 ft into R-2: mark 25,962. P-93 leaves the snowshoe at 25,318. Walk the spans out from there."
      ],
      found: { art: 'plow', text: "P-96 is snapped off about four feet up and lying in the ditch. The plow wing caught it and dragged the cable until it let go about 20 ft past the butt. Fibers are stretched and shattered; a few broke square enough to throw a small reflection. Power co has a new pole on the way; you're splicing behind them." },
      debrief: [
        "Signature: the trace runs clean to 7,388 m and falls straight into the noise with no reflection. That's a stretch break: the fibers necked down and shattered, so there's no clean glass-to-air face to reflect. A few strands (5, 17, 30) broke square enough to show a small spike, -41 to -52 dB, nowhere near the -14 dB of a clean cleave. Same distance on every strand, so the whole cable is gone at one point.",
        "Distance chain: 7,388 m display, minus the 1000 m launch = 6,388 m of fiber from the FDP. Minus 140 ft (42.7 m) of IFC = 6,345 m of OSP fiber = 20,817 ft. An SZ-stranded loose tube carries more fiber than sheath: the helix factor on this 144ct is 1.6%, so 20,817 / 1.016 = 20,490 ft of cable from the entrance splice.",
        "Marks: R-1 starts at 10,232 at the entrance splice and ends at 21,964 in SC-55, so it used 11,732 ft. That leaves 8,757 ft on R-2, which starts at 17,205 and counts up: mark 25,962. The as-built has P-93 leaving its snowshoe at 25,318, so the break is 644 ft of cable past P-93. At 0.2% aerial allowance that's 643 ft of ground: P-94 (181), P-95 (223), P-96 (218) is 622 ft, so the break is about 21 ft past P-96. Truth: 22 ft past P-96 toward P-97.",
        "Jacket marks are only good to about +/-1% of length, so an 8,757 ft run into a reel could be off 90 ft either way. That's why you work from the nearest recorded mark (P-93, 644 ft back) instead of trusting a long run from the splice.",
        "Same answer the long way: out to P-96 there's 50 ft of entrance coil, 95 ft of risers (P-1, P-38, P-39), 880 ft of slack (8 snowshoes plus the 2 handhole coils at the road crossing) and 120 ft of coil at SC-55. 20,490 minus those 1,145 ft, minus 365 ft of underground run, leaves 18,980 ft of aerial cable = 18,942 ft of aerial ground. Add the 365 ft of UG: 19,307 ft from the hut, about 21 ft past P-96.",
        "The trap: read 6,388 m as 20,957 ft of road and you send the crew to P-104, 1,649 ft past the pole that's lying in the ditch. Slack, coils, risers and the helix factor add up to about 8.5% on this route.",
        "Settings: 100 ns, 20 km range (2.5x the route), 30 s, 1310 and 1550 with the launch. A break this size shows at any pulse. The work was all in the as-built."
      ].join('\n\n'),
      ideal: { lambdas: [1310, 1550], pulseNs: 100, rangeM: 20000, avgSec: 30, launch: true, strand: 1 },
      farEndShot: false
    });
  })();

  // ======================================================= 3. GLAZE
  (function () {
    const B = build({
      seed: 'glaze', marksEvery: 10,
      firstReel: { id: 'R-1', markStart: 1842, markDir: 1 },
      segs: [
        { s: { id: 'AUG-HUT', kind: 'hut', label: 'North Augusta hut' } },
        { s: { id: 'P-1', spanFt: 140, riserFt: 30 } },
        { poles: 229, span: [170, 240] },
        { s: { id: 'P-231', spanFt: 150, riserFt: 30 } },
        { s: { id: 'FDH-BL', kind: 'cabinet', spanFt: 80, slackFt: 40, label: 'FDH-BL (Belgrade Lakes)' } }
      ],
      auto: { slackEveryFt: [1600, 2400], slackFt: 100, reelFt: [12000, 15500], coilFt: 75, descFrac: 0.25 }
    });
    B.structures[B.structures.length - 1].end = {
      refl: -58, label: 'FDH-BL feeder panel (SC/APC, capped)',
      pon: { strands: range(1, 4), ratio: 32, populated: 27, dropM: [250, 2800], ontRefl: -55, label: 'FDH-BL splitter 1:32' }
    };
    S.push({
      id: 'glaze', title: 'Glaze', town: 'Belgrade', county: 'Kennebec',
      difficulty: 2, order: 3,
      when: 'Thu Dec 11, 06:05', weather: '31°F, freezing rain tapering to drizzle, half an inch of ice on everything',
      teaches: ['macrobend', 'wavelength tells: 1310 vs 1550 vs 1625', 'in-service testing on 1625/1650', 'errors, not LOS'],
      ticket: {
        number: 'INC-25402', priority: 'P2', opened: '03:48', source: 'NOC',
        summary: 'Errors / low RX: AUG-OLT2 PON 1/2/1-1/2/4, Belgrade Lakes (FDH-BL), 7 XGS ONTs LOS',
        body: [
          'Since 02:30 BIP and FEC uncorrectables climbing on AUG-OLT2 1/2/1 1/2/2 1/2/3 1/2/4 (FDH-BL).',
          'Downstream: GPON ONT RX down 0.8-1.0 dB, XGS ONT RX down 1.4-1.9 dB vs yesterday. 7 XGS ONTs LOS (far end), 0 GPON LOS.',
          'Upstream: OLT RX from ONTs flat, within 0.1 dB.',
          'Belgrade town office 10G LR (strands 13/14, 1310) clean, no errors.',
          'Ice storm. No power alarms at FDH-BL or the hut.',
          'PONs still carrying 104 subs, most of them working. Do not drop them.'
        ].join('\n'),
        customers: 104
      },
      briefing: 'Nothing\'s down hard, but Belgrade Lakes subs are taking errors and a handful of XGS are dark. Half an inch of ice came down overnight and it\'s still dripping. Those PONs are carrying traffic, so no 1310 or 1550 into a lit feeder. Find it and I\'ll roll a bucket.',
      hut: { id: 'AUG-HUT', name: 'North Augusta hut', ifcFt: 160, entranceSplice: { loss: 0.04, coilFt: 50 } },
      cable: {
        name: 'F3 96ct loose tube, lashed on 1/4 in EHS strand', count: 96, fiberType: 'G652D', efl: 0.015, sag: 0.0015,
        spec: '96F (8 x 12) SZ-stranded loose tube, G.652.D. Helix factor 1.5% (fiber length over sheath length). IOR 1.4676 @1310, 1.4682 @1550. Sequential ft marks, restart per reel, tolerance +/-1% of length. Aerial allowance 0.15% (sag).'
      },
      strands: {
        lit: [1, 2, 3, 4, 13, 14], traffic: [1270, 1310, 1490, 1577], trafficByStrand: { 13: [1310], 14: [1310] }, inServiceOk: [1, 2, 3, 4],
        notes: 'Tube 1 (Blue): 1-4 PON feeders to FDH-BL (AUG-OLT2 1/2/1 to 1/2/4), GPON + XGS coexistence, in service. 5-12 spare, run through to FDH-BL. Tube 2: 13/14 Belgrade town office 10G LR (lit). 15-24 spare. Tubes 3-8 spare.',
        assign: Object.assign(strandMap([[1, 4, 'PON 1/2/# feeder, FDH-BL (in service)'], [5, 96, 'Spare, to FDH-BL']]), { 1: 'PON 1/2/1 feeder, FDH-BL (in service)', 2: 'PON 1/2/2 feeder, FDH-BL (in service)', 3: 'PON 1/2/3 feeder, FDH-BL (in service)', 4: 'PON 1/2/4 feeder, FDH-BL (in service)', 13: 'Belgrade town office 10G, TX (lit)', 14: 'Belgrade town office 10G, RX (lit)' })
      },
      launchCableM: 1000, roadMph: 40,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{ id: 'F1', type: 'bend', at: 'P-188', offsetFt: 70, strands: 'all', params: { loss: { 1310: 0.025, 1550: 1.25, 1625: 2.6, 1650: 3.3 }, vary: 0.2 }, label: 'Ice-load bend' }],
      map: {
        w: 1000, h: 620,
        road: [[748, 586], [716, 540], [690, 480], [676, 420], [650, 360], [612, 306], [566, 262], [520, 226], [470, 196], [420, 170], [372, 150], [330, 128], [300, 104]],
        otherRoads: [
          { name: 'Rt 3', pts: [[748, 586], [820, 570], [900, 548], [1000, 532]] },
          { name: 'Rt 27 south (Augusta)', pts: [[748, 586], [760, 620]] },
          { name: 'I-95', pts: [[900, 620], [880, 500], [850, 380], [830, 260], [820, 120], [812, 0]] },
          { name: 'Rt 23', pts: [[650, 360], [700, 330], [760, 290], [800, 250]] },
          { name: 'Rt 8/11', pts: [[470, 196], [520, 150], [580, 100], [640, 40], [660, 0]] },
          { name: 'Rt 135', pts: [[250, 620], [300, 500], [360, 380], [410, 270], [445, 183], [462, 162], [480, 152]] },
          { name: 'Rt 27 north (Rome)', pts: [[300, 104], [290, 60], [284, 0]] }
        ],
        water: [
          { name: 'Great Pond', pts: [[330, 90], [380, 60], [470, 40], [540, 50], [560, 90], [520, 130], [460, 150], [400, 150], [350, 132]] },
          { name: 'Long Pond', pts: [[160, 0], [250, 0], [262, 60], [270, 120], [252, 190], [236, 260], [210, 300], [186, 240], [180, 160], [164, 80]] },
          { name: 'Messalonskee Lake', pts: [[700, 200], [730, 160], [770, 120], [790, 150], [780, 210], [756, 262], [728, 250]] }
        ],
        labels: [
          { x: 760, y: 600, text: 'North Augusta', kind: 'town' },
          { x: 680, y: 400, text: 'Sidney', kind: 'town' },
          { x: 520, y: 240, text: 'Belgrade', kind: 'town' },
          { x: 395, y: 215, text: 'Belgrade Depot', kind: 'town' },
          { x: 380, y: 330, text: 'Rt 135', kind: 'road' },
          { x: 300, y: 130, text: 'Belgrade Lakes', kind: 'town' },
          { x: 450, y: 95, text: 'Great Pond', kind: 'water' },
          { x: 210, y: 140, text: 'Long Pond', kind: 'water' },
          { x: 745, y: 190, text: 'Messalonskee Lake', kind: 'water' },
          { x: 600, y: 330, text: 'Rt 27', kind: 'road' },
          { x: 860, y: 420, text: 'I-95', kind: 'road' }
        ]
      },
      hints: [
        "Errors, not LOS, and downstream took the hit while upstream barely moved: 1490 and 1577 are hurting, 1270 and 1310 are not. What kind of loss gets worse as the wavelength goes up?",
        "Shoot a dark spare in the same cable at 1310 and 1550, or 1625. Or shoot a lit feeder in service on the filtered 1625/1650 port. Compare the same spot at each wavelength.",
        "At 1550 there's a 1.12 dB event at 13,555 m that the 1310 table doesn't even list: a bend. 13,555 minus 1000 launch minus 48.8 m IFC = 12,507 m = 41,032 ft of fiber = 40,426 ft of cable at 1.5% helix. R-1 and R-2 used 29,497 ft, so you're 10,929 ft into R-3: mark 17,672. P-189 comes in at 17,812."
      ],
      found: { art: 'ice', text: "Rt 27 between P-188 and P-189: a glazed birch top snapped and is hung up on the cable about 70 ft off P-188, dragging it down into a tight kink against the lashing. No break. The crew cut the top off, knocked the ice off the span, and the kink relaxed. XGS ONTs came back while they were still in the bucket." },
      debrief: [
        "Signature: a non-reflective loss at 13,555 m that is 0.02 dB at 1310, 1.12 dB at 1550 and 2.32 dB at 1625 on spare strand 5. A splice or a crush is nearly flat with wavelength. A macrobend leaks light out of the core much harder at long wavelengths, where the mode field is bigger and less tightly held. That's why GPON downstream at 1490 lost 0.8 to 1 dB, XGS downstream at 1577 lost 1.4 to 1.9 dB and dropped the far ONTs, and upstream at 1270 and 1310 didn't move. Customers saw errors, not a cut.",
        "The traps: shoot only 1310 and the auto table lists two reel splices (SC-66 at 5,450 m and SC-196 at 14,083 m) and nothing at all at 13,555 m. The cable looks clean. Shoot a lit feeder at 1310 or 1550 and you get a live-fiber warning and a useless trace, after putting OTDR pulses into a PON with 104 subs on it. The right moves: a dark spare at 1310 plus 1550 (or 1625), or a lit feeder in service on the 1625/1650 filtered port, where the bend is even bigger.",
        "Distance chain: 13,555 m display minus the 1000 m launch = 12,555 m of fiber. Minus 160 ft (48.8 m) of IFC = 12,507 m = 41,032 ft of OSP fiber. Divide by 1.015 for the 1.5% helix factor: 40,426 ft of cable from the entrance splice.",
        "Marks: R-1 ran 1,842 to 16,069 (14,227 ft) to SC-66. R-2 was installed descending, 21,175 down to 5,905 (15,270 ft) to SC-137. Together 29,497 ft. R-3 starts at 6,743 and counts up, so 10,929 ft in is mark 17,672. P-189 shows 17,812 coming in, 140 ft of cable later. At 0.15% aerial allowance that's 140 ft of ground back from P-189 on a 209 ft span: about 69 ft off P-188.",
        "Settings: 100 ns, 40 km range, 30 s, 1 km launch, three wavelengths. The bend is big enough that pulse width doesn't matter. Wavelength does."
      ].join('\n\n'),
      ideal: { lambdas: [1310, 1550, 1625], pulseNs: 100, rangeM: 40000, avgSec: 30, launch: true, strand: 5 },
      farEndShot: false
    });
  })();

  // ======================================================= 4. SQUIRREL TAX
  (function () {
    const B = build({
      seed: 'squirrel-tax', marksEvery: 10,
      firstReel: { id: 'R-1', markStart: 6405, markDir: 1 },
      segs: [
        { s: { id: 'BGR-HUT', kind: 'hut', label: 'Bangor hut' } },
        { s: { id: 'HH-1', kind: 'handhole', spanFt: 210, slackFt: 50, label: 'HH-1 (Main St)' } },
        { s: { id: 'HH-2', kind: 'handhole', spanFt: 395, slackFt: 50, label: 'HH-2 (Main St)' } },
        { s: { id: 'HH-3', kind: 'handhole', spanFt: 420, slackFt: 50, label: 'HH-3 (Main St)' } },
        { s: { id: 'HH-4', kind: 'handhole', spanFt: 380, slackFt: 50, label: 'HH-4 (Main St, south)' } },
        { s: { id: 'P-1', spanFt: 60, riserFt: 30 } },
        { poles: 38, span: [95, 145] },
        { poles: 95, span: [150, 215] },
        { s: { id: 'P-135', spanFt: 165, riserFt: 30 } },
        { s: { id: 'FDH-HD', kind: 'cabinet', spanFt: 75, slackFt: 40, label: 'FDH-HD (Hampden, Main Rd N)' } }
      ],
      set: { 'P-112': { slackFt: 100, note: 'Snowshoe, tree line' } },
      auto: { slackEveryFt: [1400, 2100], slackFt: 100, reelFt: [9500, 12500], coilFt: 60, descFrac: 0.3 }
    });
    B.structures[B.structures.length - 1].end = {
      refl: -58, label: 'FDH-HD feeder panel (SC/APC, capped)',
      pon: { strands: range(1, 6), ratio: 32, populated: 29, dropM: [200, 2600], ontRefl: -55, label: 'FDH-HD splitter 1:32' },
      byStrand: { 13: -45 }
    };
    S.push({
      id: 'squirrel-tax', title: 'Squirrel Tax', town: 'Hampden', county: 'Penobscot',
      difficulty: 3, order: 4,
      when: 'Sat Sep 20, 14:25', weather: '64°F, sunny, light S wind',
      teaches: ['partial cable damage', 'shoot more than one strand', 'bend vs break by wavelength', 'damage inside a slack loop'],
      ticket: {
        number: 'INC-25877', priority: 'P1', opened: '13:58', source: 'NOC',
        summary: 'LOS: BGR-OLT3 PON 1/3/1, 1/3/2, 1/3/5 (89 subs); errors 1/3/3, 1/3/4; Hampden town office P2P',
        body: [
          '13:41 LOS 1/3/1 (31 ONTs), 13:44 LOS 1/3/2 (29), 13:52 LOS 1/3/5 (29). All FDH-HD, Hampden.',
          '1/3/3 and 1/3/4: FEC corrected climbing since 13:39, far ONTs RX -26 to -28.',
          '1/3/6 same FDH clean.',
          'Hampden town office P2P (strand 13, 1G BiDi 1310 up / 1550 down): CRC on the 1550 side since 13:30, 1310 side clean.',
          'Alarms came in over 13 min, not all at once. No power, no weather.',
          'Not a clean cut?'
        ].join('\n'),
        customers: 89
      },
      briefing: 'Hampden lost three PONs one at a time over about ten minutes, two more are taking errors, and the town office link is flaky on one color only. That\'s not a truck. Some of that feeder is still carrying customers, so pick your strands.',
      hut: { id: 'BGR-HUT', name: 'Bangor hut', ifcFt: 180, entranceSplice: { loss: 0.04, coilFt: 50 } },
      cable: {
        name: 'F4 72ct loose tube, lashed', count: 72, fiberType: 'G652D', efl: 0.014, sag: 0.0012,
        spec: '72F (6 x 12) SZ-stranded loose tube, G.652.D. Helix factor 1.4% (fiber length over sheath length). IOR 1.4676 @1310, 1.4682 @1550. Sequential ft marks, restart per reel, tolerance +/-1% of length. Aerial allowance 0.12% (sag). Downtown in 2 in conduit, HH-1 to HH-4.'
      },
      strands: {
        lit: [3, 4, 6, 13], traffic: [1270, 1310, 1490, 1577], trafficByStrand: { 13: [1310, 1550] }, inServiceOk: [3, 4, 6],
        notes: 'Tube 1 (Blue): 1-6 PON feeders to FDH-HD (BGR-OLT3 1/3/1 to 1/3/6). 7-12 spare. Tube 2 (Orange): 13 Hampden town office 1G BiDi (lit). 14-24 spare. Tubes 3-6 spare. All spares run through to FDH-HD.',
        assign: Object.assign(strandMap([[1, 6, 'PON 1/3/# feeder, FDH-HD'], [7, 72, 'Spare, to FDH-HD']]), { 3: 'PON 1/3/3 feeder, FDH-HD (in service, errors)', 4: 'PON 1/3/4 feeder, FDH-HD (in service, errors)', 6: 'PON 1/3/6 feeder, FDH-HD (in service)', 13: 'Hampden town office 1G BiDi (lit)' })
      },
      launchCableM: 500, roadMph: 30,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{
        id: 'F1', type: 'break', at: 'P-112', inSlack: true, slackFrac: 0.35, strands: [1, 2, 5], params: { refl: null },
        perStrand: {
          2: { refl: -38 },
          3: { type: 'bend', loss: { 1310: 0.35, 1550: 1.9, 1625: 3.4, 1650: 4.1 } },
          4: { type: 'bend', loss: { 1310: 0.22, 1550: 1.3, 1625: 2.5, 1650: 3.1 } },
          7: { type: 'bend', loss: { 1310: 0.12, 1550: 0.75, 1625: 1.5, 1650: 1.9 } },
          13: { type: 'bend', loss: { 1310: 0.4, 1550: 3.4, 1625: 5.6, 1650: 6.6 } },
          15: { type: 'bend', loss: { 1310: 0.05, 1550: 0.4, 1625: 0.9, 1650: 1.2 } }
        },
        label: 'Rodent damage'
      }],
      map: {
        w: 1000, h: 620,
        road: [[640, 70], [632, 108], [626, 140], [616, 176], [600, 220], [580, 262], [556, 300], [528, 338], [494, 374], [460, 410], [424, 444], [388, 478], [352, 512], [322, 548]],
        otherRoads: [
          { name: 'Hammond St', pts: [[640, 70], [560, 60], [460, 56], [340, 50]] },
          { name: 'State St', pts: [[640, 70], [700, 40], [760, 10], [780, 0]] },
          { name: 'I-395', pts: [[380, 240], [480, 250], [580, 262], [690, 272], [800, 286], [1000, 300]] },
          { name: 'I-95', pts: [[180, 620], [200, 500], [230, 380], [270, 260], [320, 150], [360, 60], [380, 0]] },
          { name: 'Western Ave', pts: [[322, 548], [260, 540], [180, 530], [80, 520]] }
        ],
        water: [
          { name: 'Penobscot River', pts: [[690, 0], [730, 0], [730, 80], [716, 160], [690, 250], [660, 330], [620, 400], [570, 470], [520, 540], [480, 620], [420, 620], [470, 530], [520, 460], [570, 390], [610, 320], [640, 240], [670, 150], [690, 70]] },
          { name: 'Kenduskeag Stream', pts: [[560, 0], [578, 0], [616, 26], [692, 40], [694, 50], [612, 38], [572, 18]] },
          { name: 'Souadabscook Stream', pts: [[160, 447.1], [260, 465.1], [377.2, 487.1], [460, 502.1], [532, 515.1], [532, 517.1], [460, 504.1], [377.2, 489.1], [260, 467.1], [160, 449.1]] }
        ],
        labels: [
          { x: 600, y: 50, text: 'Bangor', kind: 'town' },
          { x: 800, y: 140, text: 'Brewer', kind: 'town' },
          { x: 300, y: 590, text: 'Hampden', kind: 'town' },
          { x: 640, y: 380, text: 'Penobscot River', kind: 'water' },
          { x: 230, y: 430, text: 'Souadabscook Stream', kind: 'water' },
          { x: 470, y: 340, text: 'Rt 1A', kind: 'road' },
          { x: 440, y: 232, text: 'I-395', kind: 'road' }
        ]
      },
      hints: [
        "Three PONs went one at a time over ten minutes, two more are erroring, and the BiDi only hurts on its 1550 side. That's partial damage, not a cut. Shoot more than one strand, and leave the lit ones alone.",
        "Shoot a dead feeder (1, 2 or 5) for the location, then dark spares in different tubes at 1310 and 1550. Broken, bent and clean strands each tell you something.",
        "6,931 m minus 500 launch minus 54.9 m IFC = 6,376 m = 20,918 ft of fiber = 20,629 ft of cable at 1.4% helix. R-1 used 12,352 ft, so you're 8,277 ft into R-2: mark 16,472. Look at P-112's in and out marks."
      ],
      found: { art: 'squirrel', text: "Found it in the snowshoe on P-112, right at the tree line. A red squirrel chewed through the jacket in two spots on the loop and got into the blue and orange tubes. Three blue fibers bitten clean through, a few more nicked and kinked. Pine cone scales and jacket shavings all over the ground under it." },
      debrief: [
        "Signature by strand: 1, 2 and 5 end at 6,931 m (2 shows a -38 dB spike, the other two are non-reflective). 7 and 15, dark spares, go right through with a loss at the same spot: 7 is 0.12 dB at 1310 and 0.75 dB at 1550, 15 is too small for the 1310 table and 0.40 dB at 1550. Everything else runs clean to FDH-HD. Same distance on every affected strand, some broken, some bent, most untouched: localized damage to two tubes. In September, at the tree line, that's a squirrel.",
        "The ticket already said it: alarms over thirteen minutes (one fiber at a time), and the town office BiDi erroring only on its 1550 side. Strand 13 took a kink worth about 3.4 dB at 1550 and a few tenths at 1310, enough to push the 1550 receiver into CRC errors while 1310 stayed clean. A truck or a plow takes everything in one second.",
        "Strand traps: shoot a clean spare like 20 and you'd call the cable fine. Shoot 3, 4, 6 or 13 at 1310 or 1550 and you're into live traffic, and 13 is a P2P with no filtered test port, so any shot drops the town office.",
        "Distance chain: 6,931 m minus the 500 m launch = 6,431 m of fiber. Minus 180 ft (54.9 m) of IFC = 6,376 m = 20,918 ft of OSP fiber. Divide by 1.014 for the 1.4% helix factor: 20,629 ft of cable. Downtown that includes four handholes with 50 ft coils each, in 1,465 ft of conduit.",
        "Marks: R-1 ran 6,405 to 18,757 (12,352 ft) to SC-69. R-2 starts at 8,195: 8,277 ft in is mark 16,472. P-112 shows 16,438 in and 16,538 out, so the damage is about 34 ft into P-112's 100 ft snowshoe. Not in a span at all. Send the crew to the pole and have them look at the loop.",
        "Settings: 100 ns, 20 km, 30 s, 500 m launch, 1310 and 1550. Spans in town are 95 to 145 ft, so a mistake of a few hundred feet is two or three poles."
      ].join('\n\n'),
      ideal: { lambdas: [1310, 1550], pulseNs: 100, rangeM: 20000, avgSec: 30, launch: true, strand: 1, alsoStrands: [7, 15] },
      farEndShot: false
    });
  })();

  // ======================================================= 5. OPENING DAY
  (function () {
    const B = build({
      seed: 'opening-day', marksEvery: 10,
      firstReel: { id: 'R-1', markStart: 2275, markDir: 1 },
      segs: [
        { s: { id: 'ASH-HUT', kind: 'hut', label: 'Ashland hut' } },
        { s: { id: 'P-1', spanFt: 150, riserFt: 30 } },
        { poles: 6, span: [120, 160] },
        { s: { id: 'P-8', spanFt: 140, riserFt: 30 } },
        { s: { id: 'HH-1', kind: 'handhole', spanFt: 50, slackFt: 40, label: 'HH-1 (Aroostook River bridge, south)' } },
        { s: { id: 'HH-2', kind: 'handhole', spanFt: 610, slackFt: 40, bridge: true, label: 'HH-2 (Aroostook River bridge, north)' } },
        { s: { id: 'P-9', spanFt: 55, riserFt: 30 } },
        { poles: 160, span: [180, 255] },
        { s: { id: 'P-170', spanFt: 190, riserFt: 30 } },
        { s: { id: 'FDH-NP', kind: 'cabinet', spanFt: 45, slackFt: 40, label: 'FDH-NP (Nashville Plt)' } },
        { s: { id: 'P-171', spanFt: 60, riserFt: 30 } },
        { poles: 255, span: [180, 255] },
        { s: { id: 'P-427', spanFt: 180, riserFt: 30 } },
        { s: { id: 'FDH-PL', kind: 'cabinet', spanFt: 70, slackFt: 40, label: 'FDH-PL (Portage Lake)' } }
      ],
      set: {
        'FDH-NP': {
          patch: { strands: range(13, 36), loss: 0.25, refl: -50, label: 'FDH-NP pass-through panel (UPC)' },
          terminate: { strands: range(1, 12), refl: -58, label: 'FDH-NP feeder panel (SC/APC)', pon: { strands: range(1, 4), ratio: 32, populated: 24, dropM: [200, 2800], ontRefl: -55, label: 'FDH-NP splitter 1:32' } }
        },
        'P-171': { note: 'Riser pole for FDH-NP. Gravel pull-off across the road' }
      },
      auto: { slackEveryFt: [1600, 2400], slackFt: 100, reelFt: [12500, 16000], coilFt: 60, descFrac: 0.3 }
    });
    B.structures[B.structures.length - 1].end = {
      refl: -58, label: 'FDH-PL feeder panel (SC/APC, capped)',
      pon: { strands: [13, 14, 15], ratio: 32, populated: 22, dropM: [250, 3500], ontRefl: -55, label: 'FDH-PL splitter 1:32' }
    };
    S.push({
      id: 'opening-day', title: 'Opening Day', town: 'Ashland', county: 'Aroostook',
      difficulty: 3, order: 5,
      when: 'Sat Nov 1, 16:50', weather: '34°F, overcast, snow squalls, W 10',
      teaches: ['pulse width vs resolution', 'attenuation dead zone behind a reflective event', 'multiple close events', 'pick a strand that goes past the cabinet'],
      ticket: {
        number: 'INC-25960', priority: 'P1', opened: '16:31', source: 'NOC',
        summary: 'LOS: ASH-OLT1 PON 1/1/9, 1/1/10 (61 subs, FDH-PL Portage Lake); errors 1/1/11',
        body: [
          '16:18:05 LOS 1/1/9 (33 ONTs) and 1/1/10 (28), FDH-PL Portage Lake.',
          '16:18:05 same second: 1/1/11 (FDH-PL) FEC climbing, ONT RX down 2-3 dB. Still up.',
          'FDH-NP (Nashville Plt) PONs 1/1/1-1/1/4 all clean.',
          'No power alarms. No weather to speak of.',
          'It\'s opening day. Just saying.'
        ].join('\n'),
        customers: 61
      },
      briefing: 'Portage lost two PONs a little after four on opening day and a third is taking errors. Nashville Plantation cabinet\'s fine. You know what that usually means up here. There\'s about an hour of daylight left: give the crew a span so they\'re not glassing the whole line in the dark.',
      hut: { id: 'ASH-HUT', name: 'Ashland hut', ifcFt: 120, entranceSplice: { loss: 0.04, coilFt: 50 } },
      cable: {
        name: 'F5 48ct loose tube, lashed', count: 48, fiberType: 'G652D', efl: 0.012, sag: 0.0015,
        spec: '48F (4 x 12) SZ-stranded loose tube, G.652.D. Helix factor 1.2% (fiber length over sheath length). IOR 1.4676 @1310, 1.4682 @1550. Sequential ft marks, restart per reel, tolerance +/-1% of length. Aerial allowance 0.15% (sag). Crosses the Aroostook in conduit on the Rt 11 bridge.'
      },
      strands: {
        lit: [1, 2, 3, 4, 15], traffic: [1270, 1310, 1490, 1577], inServiceOk: [1, 2, 3, 4, 15],
        notes: 'Tube 1 (Blue): 1-4 PON feeders ending at FDH-NP (1/1/1 to 1/1/4), 5-12 spare ending at FDH-NP. Tube 2 (Orange): 13-15 PON feeders to FDH-PL (1/1/9 to 1/1/11), patched through FDH-NP on UPC; 16-24 spare, patched through. Tube 3 (Green) 25-36 spare, patched through. Tube 4 (Brown) 37-48 spare, fusion spliced through FDH-NP.',
        assign: Object.assign(strandMap([[1, 4, 'PON 1/1/# feeder, FDH-NP'], [5, 12, 'Spare, ends at FDH-NP'], [16, 36, 'Spare, patched thru FDH-NP to FDH-PL'], [37, 48, 'Spare, spliced thru FDH-NP to FDH-PL']]), { 13: 'PON 1/1/9 feeder, FDH-PL (patched at FDH-NP)', 14: 'PON 1/1/10 feeder, FDH-PL (patched at FDH-NP)', 15: 'PON 1/1/11 feeder, FDH-PL (patched at FDH-NP, in service)' })
      },
      launchCableM: 1000, roadMph: 45,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{
        id: 'F1', type: 'multi', at: 'P-171', offsetFt: 100, strands: [13, 14, 15, 16, 17, 25, 26, 27], label: 'Shotgun pellets',
        params: { events: [] },
        perStrand: {
          13: { events: [{ dFt: 0, t: 'break', refl: null }] },
          14: { events: [{ dFt: 1, t: 'crack', loss: { 1310: 0.55, 1550: 0.6, 1625: 0.65 }, refl: -52 }, { dFt: 42, t: 'break', refl: null }] },
          15: { events: [{ dFt: 0, t: 'bend', loss: { 1310: 0.3, 1550: 0.9, 1625: 1.4, 1650: 1.7 } }, { dFt: 43, t: 'crack', loss: { 1310: 1.0, 1550: 1.1, 1625: 1.2 }, refl: -47 }] },
          16: { events: [{ dFt: 40, t: 'break', refl: -44 }] },
          17: { events: [{ dFt: 3, t: 'crack', loss: 0.4, refl: -50 }] },
          25: { events: [{ dFt: 44, t: 'bend', loss: { 1310: 0.1, 1550: 0.5, 1625: 0.9 } }] },
          26: { events: [{ dFt: 2, t: 'break', refl: null }] },
          27: { events: [{ dFt: 41, t: 'crack', loss: 0.3, refl: -52 }] }
        }
      }],
      map: {
        w: 1000, h: 620,
        road: [[560, 600], [557, 566], [552, 520], [548, 470], [538, 410], [530, 340], [516, 280], [502, 220], [494, 160], [480, 110], [468, 70], [454, 40]],
        anchors: { 'HH-1': 1, 'HH-2': 2, 'FDH-NP': 5 },
        otherRoads: [
          { name: 'Rt 11 south (Masardis)', pts: [[560, 590], [520, 606], [470, 620]] },
          { name: 'Rt 163 (Presque Isle Rd)', pts: [[552, 520], [640, 512], [760, 500], [880, 486], [1000, 476]] },
          { name: 'Portage village', pts: [[454, 40], [420, 30], [380, 20]] }
        ],
        water: [
          { name: 'Aroostook River', pts: [[0, 520], [120, 530], [260, 540], [400, 540], [500, 534], [600, 528], [700, 510], [820, 480], [1000, 440], [1000, 462], [820, 502], [700, 532], [600, 550], [500, 556], [400, 562], [260, 562], [120, 552], [0, 542]] },
          { name: 'Machias River', pts: [[610, 620], [616, 590], [606, 552], [596, 548], [600, 584], [592, 620]] },
          { name: 'Portage Lake', pts: [[300, 0], [440, 0], [436, 20], [400, 40], [360, 60], [320, 64], [290, 40]] }
        ],
        labels: [
          { x: 610, y: 590, text: 'Ashland', kind: 'town' },
          { x: 600, y: 300, text: 'Nashville Plt', kind: 'town' },
          { x: 500, y: 26, text: 'Portage', kind: 'town' },
          { x: 340, y: 30, text: 'Portage Lake', kind: 'water' },
          { x: 250, y: 575, text: 'Aroostook River', kind: 'water' },
          { x: 470, y: 330, text: 'Rt 11', kind: 'road' },
          { x: 800, y: 470, text: 'Rt 163', kind: 'road' }
        ]
      },
      hints: [
        "Nashville Plt is fine and Portage isn't, so it's past FDH-NP. The Portage feeders go through the FDH-NP pass-through panel on UPC connectors. What does a reflective event do to anything right behind it?",
        "Shoot a dead Portage feeder (13 or 14) with a short pulse, 30 or 100 ns. At 500 ns and up, the patch's dead zone swallows whatever is right behind it and the strand looks like it ends in or next to the cabinet.",
        "The patch is at 13,028 m and strand 13 dies at 13,093 m, 65 m past it. 65 m of fiber is 210 ft of cable: 20 ft of cabinet coil, 60 ft of conduit, the 30 ft riser on P-171, then 100 ft out the span toward P-172."
      ],
      found: { art: 'shotgun', text: "Birdshot. Two patterns about 40 ft apart, starting 100 ft out from P-171 toward P-172. The jacket is peppered and a few pellets went into the orange and green tubes. Empty 12 gauge hulls in the gravel pull-off across the road. Somebody decided the crows on the strand were fair game." },
      debrief: [
        "Signature: at 30 ns, strands 13 and 26 end non-reflectively at 13,093 m. Strand 14 shows a crack there (0.61 dB, about -52 dB) and ends 12.5 m later. 15 (lit, erroring) shows two lossy events 13 m apart and keeps going; spares 17, 25 and 27 each took one hit. Tube 4, fusion spliced through FDH-NP, is untouched. Two clusters of small events a dozen meters apart, some reflective, some bends, on one side of the cable: pellets.",
        "The dead-zone trap: the Portage feeders are patched through FDH-NP on UPC, a -50 dB reflection at 13,028 m. From 30 up to 275 ns the receiver recovers in time to show 65 m of clean backscatter before the strand dies. At 500 ns the auto table puts the end on the patch itself (13,022 m), and at 1 µs it puts it at 13,049 m, in the conduit run out of the cabinet. It looks like the jumper at FDH-NP is unplugged, or the cable died right at the cabinet. On lit strand 15 shot in service at 1625 with 1 µs, the patch and both pellet hits merge into one reflective event with about 3 dB of loss: a bad patch, by the look of it. Open the cabinet and you've burned the last of the daylight while the damage is 160 ft down the road.",
        "Resolution: 100 ns (about 10 m of pulse) separates the patch from the damage. 30 ns (about 3 m) also splits strand 14's crack from its break 12.5 m later. Two patterns means two shots, which is worth telling the crew before they cut in a single splice.",
        "Distance chain: 13,093 m minus the 1000 m launch = 12,093 m of fiber. Minus 120 ft (36.6 m) of IFC = 12,057 m = 39,556 ft of OSP fiber. Divide by 1.012 for the 1.2% helix factor: 39,087 ft of cable.",
        "Marks: R-1 ran 2,275 to 17,444 (15,169 ft) to SC-67. R-2 ran 6,397 to 20,711 (14,314 ft) to SC-129. Together 29,483 ft. R-3 starts at 19,387: 9,603 ft in is mark 28,990. P-171 shows 28,890 leaving its riser, so the damage is 100 ft of cable, 100 ft of ground, out the span toward P-172. The shortcut works too: 65 m past the patch is 210 ft of cable, and the as-built accounts for 110 ft of it before the span starts.",
        "Strand choice: Tube 1 ends at FDH-NP, so it shows nothing. 15 is lit: live at 1310 and 1550, fine in service at 1625. Settings: 30 ns, 40 km range, 30 s, 1 km launch."
      ].join('\n\n'),
      ideal: { lambdas: [1310, 1550], pulseNs: 30, rangeM: 40000, avgSec: 30, launch: true, strand: 14 },
      farEndShot: false
    });
  })();

  // ======================================================= 6. GHOST OF MOOSEHEAD
  (function () {
    const B = build({
      seed: 'ghost-of-moosehead', marksEvery: 10,
      firstReel: { id: 'R-1', markStart: 14460, markDir: -1 },
      segs: [
        { s: { id: 'GRV-HUT', kind: 'hut', label: 'Greenville hut' } },
        { s: { id: 'P-1', spanFt: 130, riserFt: 30 } },
        { poles: 14, span: [110, 160] },
        { poles: 34, span: [165, 230] },
        { s: { id: 'P-50', spanFt: 185, riserFt: 30 } },
        { s: { id: 'FDH-GJ', kind: 'cabinet', spanFt: 40, slackFt: 40, label: 'FDH-GJ (Greenville Junction)' } },
        { s: { id: 'P-51', spanFt: 50, riserFt: 30 } },
        { poles: 128, span: [170, 245] },
        { s: { id: 'P-180', spanFt: 160, riserFt: 30 } },
        { s: { id: 'FDH-BM', kind: 'cabinet', spanFt: 90, slackFt: 40, label: 'FDH-BM (Big Moose)' } }
      ],
      set: {
        'FDH-GJ': {
          patch: { strands: [7, 8], loss: 0.28, refl: -50, label: 'FDH-GJ express panel (UPC, 2016)' },
          terminate: { strands: range(1, 6), refl: -58, label: 'FDH-GJ feeder panel', pon: { strands: range(1, 6), ratio: 32, populated: 25, dropM: [200, 2500], ontRefl: -55, label: 'FDH-GJ splitter 1:32' } }
        }
      },
      auto: { slackEveryFt: [1500, 2300], slackFt: 100, reelFt: [11500, 14500], coilFt: 60, descFrac: 0.3 }
    });
    B.structures[B.structures.length - 1].end = {
      refl: -14.7, label: 'FDH-BM feeder panel (SC/UPC, open)',
      pon: { strands: [7, 8], ratio: 32, populated: 29, dropM: [300, 3000], ontRefl: -55, label: 'FDH-BM splitter 1:32' }
    };
    S.push({
      id: 'ghost-of-moosehead', title: 'Ghost of Moosehead', town: 'Greenville', county: 'Piscataquis',
      difficulty: 4, order: 6,
      when: 'Fri Feb 20, 22:35', weather: '-6°F, clear and calm, stars out',
      teaches: ['ghosts from strong reflections', 'an event with no loss is not a fault', 'in-service testing at 1650', 'air-gapped connector'],
      ticket: {
        number: 'INC-26033', priority: 'P1', opened: '22:04', source: 'NOC',
        summary: 'LOS 12 / low RX 17: GRV-OLT1 PON 1/1/7 (FDH-BM, Big Moose)',
        body: [
          '21:52 GRV-OLT1 1/1/7: 12 of 29 ONTs LOS, other 17 RX -28.3 to -29.6 dBm (baseline -24.6).',
          '1/1/8 (same FDH-BM) clean. 1/1/1-1/1/6 (FDH-GJ) clean.',
          'OLT side 1/1/7: TX +3.2 dBm, laser bias and temp normal. Port reset 22:01, no change.',
          '17 subs still up on 1/1/7. Keep them up.'
        ].join('\n'),
        customers: 12
      },
      briefing: 'Big Moose feeder lost a dozen subs a little before ten and the rest are hanging on by a thread. Greenville Junction cabinet is clean, and so is the other Big Moose PON. Don\'t drop the ones that are still up: shoot 1/1/7 in service on the 1650 port.',
      hut: { id: 'GRV-HUT', name: 'Greenville hut', ifcFt: 110, entranceSplice: { loss: 0.04, coilFt: 40 } },
      cable: {
        name: 'F6 48ct loose tube, lashed', count: 48, fiberType: 'G652D', efl: 0.011, sag: 0.0015,
        spec: '48F (4 x 12) SZ-stranded loose tube, G.652.D. Helix factor 1.1% (fiber length over sheath length). IOR 1.4676 @1310, 1.4682 @1550, 1.4688 @1650. Sequential ft marks (reel 1 descending), tolerance +/-1% of length. Aerial allowance 0.15% (sag).'
      },
      strands: {
        lit: [1, 2, 3, 4, 5, 6, 7, 8], traffic: [1270, 1310, 1490, 1577], inServiceOk: [1, 2, 3, 4, 5, 6, 7, 8],
        notes: 'Tube 1 (Blue): 1-6 PON feeders ending at FDH-GJ (1/1/1 to 1/1/6). 7-8 PON feeders to FDH-BM (1/1/7, 1/1/8), patched through the FDH-GJ UPC express panel. 9-12 spare, spliced through. Tubes 2-4 spare, spliced through to FDH-BM.',
        assign: Object.assign(strandMap([[1, 6, 'PON 1/1/# feeder, FDH-GJ (in service)'], [9, 48, 'Spare, to FDH-BM']]), { 7: 'PON 1/1/7 feeder, FDH-BM (in service, patched at FDH-GJ)', 8: 'PON 1/1/8 feeder, FDH-BM (in service, patched at FDH-GJ)' })
      },
      launchCableM: 1000, roadMph: 40,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{ id: 'F1', type: 'connector', at: 'FDH-GJ', offsetFt: 0, strands: [7], params: { loss: 4.2, refl: -11.7 }, label: 'Unseated UPC jumper' }],
      map: {
        w: 1000, h: 620,
        road: [[742, 512], [700, 506], [650, 500], [604, 494], [560, 486], [520, 474], [488, 452], [462, 420], [436, 380], [410, 336], [382, 290], [350, 244], [318, 196], [292, 150], [272, 108], [256, 70]],
        anchors: { 'FDH-GJ': 4 },
        otherRoads: [
          { name: 'Rt 6/15 south', pts: [[742, 512], [790, 540], [840, 580], [880, 620]] },
          { name: 'Lily Bay Rd', pts: [[742, 512], [790, 470], [840, 420], [890, 360], [940, 300], [1000, 250]] },
          { name: 'Rt 6/15 north (Rockwood)', pts: [[256, 70], [240, 30], [230, 0]] },
          { name: 'Ski area road', pts: [[350, 244], [300, 250], [250, 262], [200, 270]] }
        ],
        water: [
          { name: 'Moosehead Lake', pts: [[330, 0], [1000, 0], [1000, 200], [920, 260], [860, 330], [800, 390], [760, 440], [730, 470], [700, 470], [680, 440], [640, 452], [600, 460], [560, 446], [520, 430], [500, 404], [476, 366], [452, 326], [430, 286], [404, 240], [380, 196], [358, 150], [342, 100]] }
        ],
        labels: [
          { x: 760, y: 540, text: 'Greenville', kind: 'town' },
          { x: 500, y: 500, text: 'Greenville Junction', kind: 'town' },
          { x: 690, y: 420, text: 'East Cove', kind: 'water' },
          { x: 520, y: 400, text: 'West Cove', kind: 'water' },
          { x: 700, y: 200, text: 'Moosehead Lake', kind: 'water' },
          { x: 170, y: 250, text: 'Big Moose Mtn', kind: 'landmark' },
          { x: 380, y: 330, text: 'Rt 6/15', kind: 'road' },
          { x: 880, y: 390, text: 'Lily Bay Rd', kind: 'road' }
        ]
      },
      hints: [
        "Look for events with no loss at all. Real faults cost dB. Then measure their distances against the biggest reflection on the trace.",
        "About 7,888 m is exactly twice about 3,944 m, and 6,888 m is twice that minus the 1000 m launch. Echoes land at multiples of a strong reflector's distance, because the light bounced off something near the OTDR and made a second trip.",
        "The real problem is the saturated reflection with 4.2 dB of loss at about 3,944 m. 3,944 minus 1000 launch minus 33.5 m IFC = 2,910 m = 9,548 ft of fiber = 9,444 ft of cable at 1.1% helix. Reel R-1 counts down from 14,460: mark 5,016. That's inside FDH-GJ (in 5,035, out 4,995)."
      ],
      found: { art: 'ghost', text: "FDH-GJ. The express jumper for 1/1/7 on the old UPC pass-through panel is backed out of its adapter, latch not engaged, a hair of air gap between the ferrules. Yesterday's splitter add was in the next row over; the door probably pushed it. Cleaned, scoped, seated it until it clicked: 0.28 dB, and all 29 ONTs are back." },
      debrief: [
        "At 1650 nm three things stand out: a saturated reflection with 4.2 dB of loss at about 3,944 m, and two small reflective events with no loss at all, at about 6,888 m and 7,888 m. The auto table lists all three. Only one of them is real. (The in-service shot goes through the WDM coupler at the FDP, whose pigtails add about a meter to every distance, so treat these as about-numbers.)",
        "The big ghost: 7,888 is 2 x 3,944. Light reflects off the air gap at FDH-GJ, comes home, bounces off the OTDR's front connector, and makes a second round trip. An air gap has two glass/air faces: it reflects about -11.7 dB on average and up to about -8.7 dB when the two add in phase, stronger than the -14.7 dB of an open UPC end. The echo lands at twice the display distance of the reflector, measured from the OTDR port, so the launch counts: without it the ghost sits at about 5,892 m.",
        "The second ghost: 6,888 = 2 x 3,944 - 1000. Same air gap, but the second bounce is off the launch-to-FDP connection at 1000 m instead of the front panel. It's weaker (the table reads about -70 dB against -65 dB) because that mated pair reflects less than the OTDR port. The tells for both: zero loss, identical backscatter on either side, exact multiples of a strong reflection, and they move when you change the launch. Send a crew to the big one and they're at P-109, 2.3 miles past the problem, looking at a clean span.",
        "The real fault: a reflection strong enough to clip the receiver plus 4.2 dB of loss is a connector with an air gap. The table shows about -23 dB because the peak is clipped; the true reflectance is much higher. The extra loss pushed the far end of a 1:32 PON over budget: twelve ONTs lost sync and the rest sat at -28 to -29.6.",
        "Distance chain: 3,944 m minus the 1000 m launch = 2,944 m of fiber. Minus 110 ft (33.5 m) of IFC = 2,910 m = 9,548 ft of OSP fiber. Divide by 1.011 for the 1.1% helix factor: 9,444 ft of cable. R-1 was installed descending from 14,460 at the hut, so the mark is about 5,016. FDH-GJ shows 5,035 in and 4,995 out: it's in the cabinet.",
        "Settings: 1650 in service, because 1/1/7 still had 17 subs and 1310 or 1550 on that feeder is live light. 100 ns, 20 km, 60 s, 1 km launch. At 30 ns the ghosts are taller, but after a 4 dB loss at 1650 the trace gets noisy enough that the auto table starts inventing events."
      ].join('\n\n'),
      ideal: { lambdas: [1650, 1625], pulseNs: 100, rangeM: 20000, avgSec: 60, launch: true, strand: 7 },
      farEndShot: false
    });
  })();

  // ======================================================= 7. GAINER
  (function () {
    const B = build({
      seed: 'gainer', marksEvery: 5,
      firstReel: { id: 'R-1', markStart: 4410, markDir: 1 },
      segs: [
        { s: { id: 'LEW-HUT', kind: 'hut', label: 'Lewiston hut' } },
        { s: { id: 'HH-1', kind: 'handhole', spanFt: 240, slackFt: 50, label: 'HH-1 (Lisbon St)' } },
        { s: { id: 'HH-2', kind: 'handhole', spanFt: 410, slackFt: 50, label: 'HH-2 (Main St)' } },
        { s: { id: 'HH-3', kind: 'handhole', spanFt: 385, slackFt: 50, label: 'HH-3 (bridge, Lewiston side)' } },
        { s: { id: 'HH-4', kind: 'handhole', spanFt: 690, slackFt: 50, bridge: true, label: 'HH-4 (bridge, Auburn side)' } },
        { s: { id: 'P-1', spanFt: 70, riserFt: 30 } },
        { poles: 42, span: [100, 150] },
        { poles: 36, span: [150, 210] },
        { s: { id: 'P-80', spanFt: 160, riserFt: 30 } },
        { s: { id: 'FDH-AU2', kind: 'cabinet', spanFt: 65, slackFt: 40, label: 'FDH-AU2 (Minot Ave)' } }
      ],
      set: {
        'P-18': { slackFt: 100 }, 'P-31': { slackFt: 100 },
        'P-36': { splice: { id: 'SC-36', coilFt: 60, loss: 0.03, reelAfter: 'R-2', markStart: 20517, markDir: -1 } },
        'P-44': { splice: { id: 'SC-A', coilFt: 60, loss: 0.03, reelAfter: 'R-3', markStart: 1076, markDir: 1, fiberTypeAfter: 'G657A1', note: 'Relocation start, CHG-4702, new G.657.A1 reel' } },
        'P-50': { slackFt: 75 },
        'P-57': { splice: { id: 'SC-B', coilFt: 60, loss: 0.03, reelAfter: 'R-2', markStart: 16795, markDir: -1, fiberTypeAfter: 'G652D', note: 'Relocation end, back to the 2017 reel' } },
        'P-68': { slackFt: 100 }
      }
    });
    B.structures[B.structures.length - 1].end = {
      refl: -58, label: 'FDH-AU2 feeder panel (SC/APC, capped)', mated: { loss: 0.2, refl: -60 },
      pon: { strands: range(1, 6), ratio: 32, populated: 28, dropM: [250, 2500], ontRefl: -55, label: 'FDH-AU2 splitter 1:32' }
    };
    S.push({
      id: 'gainer', title: 'Gainer', town: 'Lewiston', county: 'Androscoggin',
      difficulty: 4, order: 7,
      when: 'Wed Mar 4, 09:15', weather: '27°F, overcast, flurries',
      teaches: ['gainers', 'bidirectional averaging', 'G.652.D to G.657.A1 splices', 'compare strands at the same splice'],
      ticket: {
        number: 'INC-26140', priority: 'P3', opened: '07:40', source: 'NOC',
        summary: 'Low RX after relocation: LEW-OLT2 PON 1/3/5, 1/3/6 (FDH-AU2, Auburn), 3 ONTs flapping',
        body: [
          'Since CHG-4702 (Minot Ave pole relocation, new cable section spliced in 02/25):',
          '1/3/5 ONT RX avg down 0.55 dB, 1/3/6 down 0.45 dB vs pre-change. 3 far ONTs on 1/3/5 flapped overnight (cold).',
          'Other PONs to FDH-AU2 down ~0.08 dB, expected for 2 new splices.',
          'Contractor acceptance trace (shot from FDH-AU2 only, 1550) attached: SC-B reads -0.26 dB, "gainer".',
          'Northline spec is every splice under 0.10 dB bidirectional average.',
          'Gainer = bad splice? Contractor says he is done. Tell us which case to send him back into.'
        ].join('\n'),
        customers: 3
      },
      briefing: 'Minot Ave relocation contractor wants to get paid and NOC thinks his gainer is a bad splice. Two PONs lost about half a dB since the cutover. Figure out which case is actually bad before I send him back up in the bucket. You can get into FDH-AU2 if you want the other end.',
      hut: { id: 'LEW-HUT', name: 'Lewiston hut', ifcFt: 175, entranceSplice: { loss: 0.03, coilFt: 50 } },
      cable: {
        name: 'F7 96ct loose tube, lashed (2017) with G.657.A1 relocation section', count: 96, fiberType: 'G652D', efl: 0.015, sag: 0.0012,
        spec: '96F (8 x 12) SZ-stranded loose tube. 2017 reels G.652.D, IOR 1.4676 @1310 / 1.4682 @1550. Relocation reel R-3 (SC-A to SC-B) G.657.A1, IOR 1.4674 / 1.4679. Helix factor 1.5% (fiber length over sheath length). Sequential ft marks, tolerance +/-1% of length. Aerial allowance 0.12% (sag). Downtown and bridge in conduit.'
      },
      strands: {
        lit: [1, 2, 3, 4, 5, 6], traffic: [1270, 1310, 1490, 1577], inServiceOk: [1, 2, 3, 4, 5, 6],
        notes: 'Tube 1 (Blue): 1-6 PON feeders to FDH-AU2 (LEW-OLT2 1/3/1 to 1/3/6), in service. 7-12 spare, parked at FDH-AU2. Tubes 2-8 spare. Relocation spliced in trays of 12 by tube.',
        assign: Object.assign(strandMap([[1, 6, 'PON 1/3/# feeder, FDH-AU2 (in service)'], [7, 96, 'Spare, parked at FDH-AU2']]))
      },
      launchCableM: 1000, roadMph: 25,
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{
        id: 'F1', type: 'splice', at: 'P-44', strands: [5, 6, 7, 8], label: 'Pinched fibers in SC-A tray 1',
        params: { loss: { 1310: 0.2, 1550: 0.46, 1625: 0.66, 1650: 0.78 } },
        perStrand: {
          5: { loss: { 1310: 0.21, 1550: 0.48, 1625: 0.69, 1650: 0.81 } },
          6: { loss: { 1310: 0.17, 1550: 0.39, 1625: 0.57, 1650: 0.67 } },
          7: { loss: { 1310: 0.23, 1550: 0.52, 1625: 0.75, 1650: 0.88 } },
          8: { loss: { 1310: 0.14, 1550: 0.31, 1625: 0.45, 1650: 0.53 } }
        }
      }],
      map: {
        w: 1000, h: 620,
        road: [[720, 250], [676, 262], [632, 272], [598, 280], [574, 286], [500, 296], [460, 304], [424, 322], [388, 346], [350, 372], [306, 400], [262, 430], [218, 462], [176, 494], [140, 524], [110, 552]],
        anchors: { 'HH-3': 4, 'HH-4': 5 },
        otherRoads: [
          { name: 'Lisbon St', pts: [[720, 250], [780, 290], [850, 340], [940, 400], [1000, 440]] },
          { name: 'Main St (Lewiston)', pts: [[632, 272], [660, 200], [690, 120], [720, 40], [730, 0]] },
          { name: 'Court St', pts: [[460, 304], [420, 260], [370, 210], [300, 160], [220, 120]] },
          { name: 'Turner St', pts: [[424, 322], [410, 240], [400, 150], [396, 60], [390, 0]] },
          { name: 'Minot Ave', pts: [[110, 552], [70, 580], [20, 610]] }
        ],
        water: [
          { name: 'Androscoggin River', pts: [[500, 0], [540, 0], [556, 80], [560, 160], [558, 240], [562, 320], [576, 400], [600, 480], [630, 560], [650, 620], [604, 620], [584, 560], [556, 480], [530, 400], [518, 320], [516, 240], [516, 160], [508, 80]] }
        ],
        labels: [
          { x: 760, y: 230, text: 'Lewiston', kind: 'town' },
          { x: 330, y: 290, text: 'Auburn', kind: 'town' },
          { x: 590, y: 120, text: 'Androscoggin River', kind: 'water' },
          { x: 560, y: 200, text: 'Great Falls', kind: 'landmark' },
          { x: 230, y: 500, text: 'Minot Ave', kind: 'road' },
          { x: 360, y: 200, text: 'Court St', kind: 'road' }
        ]
      },
      hints: [
        "A gainer is not a bad splice. It's what the OTDR shows when the fiber after a splice scatters more light back than the fiber before it. This relocation went G.652.D to G.657.A1 and back.",
        "One direction can't give you the loss of a splice across a fiber change. Shoot strand 7 (a dark spare in the same tray as 5 and 6) from the hut, drive to FDH-AU2 and shoot it back, then average each splice. Or compare 7 against dark spares in other tubes at the same splice.",
        "Strand 7 at 1550: SC-A reads +0.22 from the hut and +0.82 from FDH-AU2, average 0.52 dB. SC-B reads +0.31 and -0.28, average 0.01. Clean dark strands at SC-A read -0.16 to -0.41 from the hut. SC-A is the bad case."
      ],
      found: { art: 'splice', text: "SC-A on P-44, tray 1. The contractor dressed the 5 to 8 group under a tie wrap and cinched it down hard on the G.652.D side, right where the fibers come off the splice sleeves. Cut the tie, re-dressed the loop, re-shot both ways: strand 5 now averages 0.04 at SC-A. SC-B was fine the whole time. That gainer is just the fiber change." },
      debrief: [
        "Why gainers happen: the OTDR measures a splice by comparing backscatter before and after it. G.657.A1 has a smaller mode field and scatters more light back than G.652.D, about -81.1 vs -81.7 dB at 1550. Going 652 to 657, the trace steps up by half the difference, 0.30 dB, on top of the real loss. Going 657 to 652 it steps down 0.30 extra. Fibers of the same type also differ by a tenth of a dB or so from reel to reel, which moves one-way splice readings a few hundredths either way. The true loss is the average of the two directions, because the backscatter term flips sign and cancels.",
        "From the hut (strand 7, 1550): SC-A at 3,530 m reads +0.22 dB, SC-B at 4,336 m reads +0.31 dB. SC-B looks worse. The contractor's report, shot from FDH-AU2, shows SC-B as a -0.26 dB gainer, and NOC read that as a bad splice. Every one-direction clue points at SC-B.",
        "From FDH-AU2 (strand 7, 1550): SC-B at 2,362 m reads -0.28 dB and SC-A at 3,168 m reads +0.82 dB. Averages: SC-A (0.22 + 0.82) / 2 = 0.52 dB, SC-B (0.31 - 0.28) / 2 = 0.01 dB. At 1310 the same shots average 0.23 and 0.01: the SC-A loss is wavelength dependent, which says pinch or bend, not a bad fusion. From the hut at 1310, SC-A reads -0.02 and doesn't even make the event table.",
        "The one-direction expert check: clean dark strands at SC-A read -0.16 to -0.41 from the hut (strand 9 is -0.41), the -0.30 fiber-type offset plus a little reel-to-reel scatter. Strand 7 reads +0.22 at the same splice, half a dB worse than any of its neighbors. Compare strands at a splice before you blame the splice.",
        "Distance to SC-A: 3,530 m minus the 1000 m launch = 2,530 m. Minus 175 ft (53.3 m) of IFC = 2,476 m = 8,125 ft of fiber. Divide by 1.015 for the 1.5% helix factor: 8,005 ft of cable. R-1 ran 4,410 to 11,185 (6,775 ft) to SC-36, then R-2 ran descending from 20,517 to 19,288 (1,229 ft). 6,775 + 1,229 = 8,004: right on the SC-A case end, where the new G.657.A1 reel R-3 starts at 1,076.",
        "Settings: 30 ns, 20 km, 60 s, 1 km launch at both ends, 1550 and 1310. Use the same pulse and wavelength both directions or the averages mean nothing."
      ].join('\n\n'),
      ideal: { lambdas: [1550, 1310], pulseNs: 30, rangeM: 20000, avgSec: 60, launch: true, strand: 7, bidirectional: true, compareStrand: 9 },
      farEndShot: true
    });
  })();

  // ======================================================= 8. DOWNEAST LONG HAUL
  (function () {
    // US-1 Ellsworth to Machias via Hancock, Sullivan, Gouldsboro, Steuben, Milbridge, Cherryfield, Harrington,
    // Columbia Falls, Jonesboro. Bridges in conduit at the Taunton River, Narraguagus (Cherryfield), Harrington River.
    const B = build({
      seed: 'downeast-long-haul', marksEvery: 20,
      firstReel: { id: 'R-1', markStart: 1510, markDir: 1 },
      segs: [
        { s: { id: 'ELL-POP', kind: 'hut', label: 'Ellsworth POP' } },
        { s: { id: 'P-1', spanFt: 160, riserFt: 30 } },
        { poles: 196, span: [200, 275] },
        { s: { id: 'P-198', spanFt: 210, riserFt: 30 } },
        { s: { id: 'HH-T1', kind: 'handhole', spanFt: 60, slackFt: 50, label: 'HH-T1 (Taunton River bridge, Hancock)' } },
        { s: { id: 'HH-T2', kind: 'handhole', spanFt: 820, slackFt: 50, bridge: true, label: 'HH-T2 (Taunton River bridge, Sullivan)' } },
        { s: { id: 'P-199', spanFt: 70, riserFt: 30 } },
        { poles: 598, span: [200, 280] },
        { s: { id: 'P-798', spanFt: 220, riserFt: 30 } },
        { s: { id: 'HH-C1', kind: 'handhole', spanFt: 55, slackFt: 50, label: 'HH-C1 (Narraguagus bridge, Cherryfield)' } },
        { s: { id: 'HH-C2', kind: 'handhole', spanFt: 260, slackFt: 50, bridge: true, label: 'HH-C2 (Narraguagus bridge, Cherryfield)' } },
        { s: { id: 'P-799', spanFt: 65, riserFt: 30 } },
        { poles: 118, span: [200, 275] },
        { s: { id: 'P-918', spanFt: 215, riserFt: 30 } },
        { s: { id: 'HH-H1', kind: 'handhole', spanFt: 240, slackFt: 50, label: 'HH-H1 (Harrington River bridge, west)' } },
        { s: { id: 'HH-H2', kind: 'handhole', spanFt: 180, slackFt: 50, bridge: true, label: 'HH-H2 (Harrington River bridge, east)' } },
        { s: { id: 'P-919', spanFt: 60, riserFt: 30 } },
        { poles: 373, span: [200, 275] },
        { s: { id: 'P-1293', spanFt: 190, riserFt: 30 } },
        { s: { id: 'MCH-HUT', kind: 'cabinet', spanFt: 140, slackFt: 60, label: 'MCH-HUT (Machias, leased colo)' } }
      ],
      inserts: [
        { after: 'P-1010', frac: 0.3, s: { id: 'HH-P1', kind: 'handhole', label: 'HH-P1 (Pleasant River bridge, west)' } },
        { after: 'HH-P1', frac: 0.5, s: { id: 'HH-P2', kind: 'handhole', label: 'HH-P2 (Pleasant River bridge, east)' } }
      ],
      set: {
        'P-1010': { riserFt: 30 },
        'HH-P1': { spanFt: 55, slackFt: 50 },
        'HH-P2': { spanFt: 230, slackFt: 50, bridge: true },
        'P-1011': { spanFt: 60, riserFt: 30 }
      },
      auto: { slackEveryFt: [1900, 2600], slackFt: 100, reelFt: [12000, 15000], coilFt: 75, descFrac: 0.3, stopAtFt: 4000, spliceLoss: 0.07 }
    });
    B.structures[B.structures.length - 1].end = { refl: -45, label: 'MCH-HUT FDP (ZR optic)', mated: { loss: 0.3, refl: -50 } };
    S.push({
      id: 'downeast-long-haul', title: 'Downeast Long Haul', town: 'Harrington', county: 'Washington',
      difficulty: 5, order: 8,
      when: 'Thu Apr 9, 14:10', weather: '46°F, steady rain, mud season',
      teaches: ['long pulse and long averaging', 'range setting', 'IOR check before you trust a distance', 'EFL and slack over a long route', 'reel marks, including descending reels'],
      ticket: {
        number: 'INC-26311', priority: 'P1', opened: '13:41', source: 'NOC',
        summary: 'LOS: ELL-POP to MCH-HUT 10G long haul down, Machias isolated (1,140 subs)',
        body: [
          '13:37:12 LOS both directions ELL-POP xe-0/0/2 <> MCH-HUT (10G ZR+, strands 1/2).',
          'MCH-HUT isolated: 1,140 subs Machias, East Machias, Whitneyville, Jonesboro. Hospital circuit rides it too.',
          'Spare pair 3/4 dark on the last light check before the hut dropped. Assume the whole cable.',
          'MCH-HUT AC good on last poll 13:36. Not power.',
          'Dig Safe has 3 emergency tickets on US-1 between Milbridge and Jonesboro today, culvert work after the washouts. No locates from us yet on any of them.',
          'MCH-HUT is in the county colo: escort only, next access 08:00 tomorrow.'
        ].join('\n'),
        customers: 1140
      },
      briefing: 'Machias is off the air: 1,140 subs and the hospital. The Machias end is locked up in the county colo until morning, so it\'s you and the Ellsworth end, 60 miles of pole line. The OTDR just came back from the contractor in Milbridge. Find it close enough that the splice trailer goes to the right town.',
      hut: { id: 'ELL-POP', name: 'Ellsworth POP', ifcFt: 210, entranceSplice: { loss: 0.05, coilFt: 60 }, fdp: { loss: 0.2, refl: -52 } },
      cable: {
        name: 'F9 48ct loose tube, lashed (1999, bought from the old CLEC)', count: 48, fiberType: 'LEGACY', efl: 0.013, sag: 0.0015,
        spec: '48F (4 x 12) SZ-stranded loose tube, 1999 vintage G.652. Helix factor 1.3% (fiber length over sheath length). IOR 1.4675 @1310, 1.4681 @1550. Sequential ft marks, restart per reel, some reels installed descending, tolerance +/-1% of length. Aerial allowance 0.15% (sag). Typical 0.23 dB/km @1550 as tested 2022.'
      },
      strands: {
        lit: [], traffic: [1550], inServiceOk: [],
        notes: 'Tube 1 (Blue): 1/2 10G ZR+ ELL-POP to MCH-HUT (down). 3/4 spare pair. 5-12 spare. Tubes 2-4 spare, dark.',
        assign: Object.assign(strandMap([[5, 48, 'Spare, dark']]), { 1: '10G long haul, ELL TX (down)', 2: '10G long haul, ELL RX (down)', 3: 'Spare pair A', 4: 'Spare pair B' })
      },
      launchCableM: 2000, roadMph: 50,
      startSettings: { lambda: 1310, pulseNs: 100, rangeM: 40000, avgSec: 15, ior: 1.4600, note: 'Left on the contractor\'s settings' },
      structures: B.structures, reels: B.reels, marksShownAt: B.marksShownAt,
      faults: [{ id: 'F1', type: 'break', at: 'P-918', offsetFt: 150, strands: 'all', params: { refl: null }, perStrand: { 2: { refl: -46 }, 9: { refl: -39 } }, label: 'Excavator cut' }],
      map: {
        w: 1000, h: 620,
        road: [[40, 214], [90, 226], [140, 250], [180, 262], [222, 266], [250, 284], [286, 300], [320, 304], [370, 312], [420, 322], [466, 352], [476, 320], [486, 285], [494, 256], [522, 250], [560, 256], [598, 264], [628, 268], [668, 266], [690, 262], [724, 262], [760, 272], [790, 290], [840, 278], [885, 258], [926, 246]],
        anchors: { 'HH-T1': 3, 'HH-T2': 4, 'HH-C1': 13, 'HH-C2': 14, 'HH-H1': 16, 'HH-H2': 17, 'HH-P1': 19, 'HH-P2': 20 },
        otherRoads: [
          { name: 'Rt 3 / US-1 west', pts: [[40, 214], [0, 200]] },
          { name: 'Rt 182', pts: [[140, 250], [220, 200], [320, 180], [420, 196], [494, 256]] },
          { name: 'Rt 186', pts: [[286, 300], [282, 360], [296, 410], [322, 420], [330, 370], [320, 304]] },
          { name: 'US-1A', pts: [[466, 352], [530, 330], [598, 264]] },
          { name: 'US-1A (Whitneyville)', pts: [[790, 290], [840, 232], [900, 222], [926, 246]] }
        ],
        water: [
          { name: 'Gulf of Maine', pts: [[0, 620], [0, 330], [60, 320], [110, 340], [150, 300], [190, 292], [220, 330], [260, 346], [300, 440], [340, 450], [360, 360], [400, 372], [440, 420], [480, 400], [500, 372], [530, 380], [560, 330], [600, 346], [640, 320], [680, 330], [720, 320], [760, 340], [800, 330], [860, 320], [900, 290], [950, 300], [1000, 300], [1000, 620]] },
          { name: 'Union River Bay', pts: [[50, 240], [70, 250], [80, 320], [40, 324], [36, 260]] },
          { name: 'Taunton Bay', pts: [[186, 250], [196, 240], [214, 250], [212, 300], [194, 296]] },
          { name: 'Narraguagus River', pts: [[500, 196], [510, 200], [514, 250], [508, 300], [496, 340], [486, 378], [476, 376], [486, 338], [498, 298], [504, 252]] },
          { name: 'Harrington River', pts: [[606, 236], [616, 242], [618, 270], [614, 300], [608, 330], [600, 330], [606, 300], [608, 270]] },
          { name: 'Pleasant River', pts: [[702, 226], [712, 234], [714, 262], [710, 300], [704, 326], [696, 324], [702, 296], [704, 262]] },
          { name: 'Machias River', pts: [[936, 190], [946, 200], [950, 240], [956, 270], [962, 300], [950, 300], [944, 272], [940, 240]] }
        ],
        labels: [
          { x: 40, y: 196, text: 'Ellsworth', kind: 'town' },
          { x: 130, y: 272, text: 'Hancock', kind: 'town' },
          { x: 222, y: 250, text: 'Sullivan', kind: 'town' },
          { x: 320, y: 286, text: 'Gouldsboro', kind: 'town' },
          { x: 400, y: 304, text: 'Steuben', kind: 'town' },
          { x: 452, y: 372, text: 'Milbridge', kind: 'town' },
          { x: 510, y: 238, text: 'Cherryfield', kind: 'town' },
          { x: 626, y: 250, text: 'Harrington', kind: 'town' },
          { x: 712, y: 216, text: 'Columbia Falls', kind: 'town' },
          { x: 792, y: 312, text: 'Jonesboro', kind: 'town' },
          { x: 930, y: 228, text: 'Machias', kind: 'town' },
          { x: 600, y: 480, text: 'Gulf of Maine', kind: 'water' },
          { x: 360, y: 250, text: 'US-1', kind: 'road' }
        ]
      },
      hints: [
        "Before you trust any distance, check the unit: IOR, launch length, wavelength, range. Somebody else had this OTDR last.",
        "The contractor left IOR at 1.4600. The cable is 1.4681 at 1550, so every meter on the display is 0.55% long. And 40 km of range won't reach Machias. Set 120 or 160 km, 1 µs or longer at 1550, a minute or more of averaging.",
        "73,888 m x 1.4600 / 1.4681 = 73,480 m. Minus 2000 launch and 64 m of IFC = 71,417 m = 234,306 ft of fiber = 231,299 ft of cable at 1.3% helix. Reels R-1 to R-16 used 218,297 ft; R-17 counts down from 30,269, so the mark is 17,267. P-918 leaves its riser at 17,403."
      ],
      found: { art: 'backhoe', text: "Harrington, US-1 at the culvert job just west of the river bridge. The excavator opened the ditch right over our conduit between P-918 and HH-H1 and ripped out about 12 ft of cable 150 ft off the riser. Emergency Dig Safe ticket called in at 06:10, no marks down yet. The operator stopped and called it in. Splice trailer is rolling from Ellsworth." },
      debrief: [
        "The unit first: the contractor left it at 1310, 100 ns, 40 km, 15 s, IOR 1.4600. Range stops at 40 km on a 100 km route, so the break never shows. At 1550 this 1999 fiber runs about 0.23 dB/km plus two dozen reel splices, and the backscatter at the break is about 17 dB down. 1 µs at 1550 gives a clean end with 30 s or more. Shorter pulses only get there with long averaging and a few dB to spare. At 1310 (0.38 dB/km) 1 µs needs the full three minutes and 10 µs is the comfortable setting. 10 µs also gives the best look at the whole route, but it smears over a kilometer and the unit samples coarser, so confirm the edge at 1 µs.",
        "Signature: the trace falls into the noise with no reflection: shattered fiber, torn out by a machine. Strands 2 and 9 show small spikes where a couple of fibers snapped square.",
        "IOR: the display is optical path divided by the IOR you set. With 1.4600 the unit shows 73,888 m. Correct it: 73,888 x 1.4600 / 1.4681 = 73,480 m, the same 73,481 m you get with the IOR set right. The 407 m difference is 1,336 ft of fiber. Skip it and the crew lands at P-922, about 1,174 ft past the break on the far side of the bridge. The error grows with distance: 0.55% of whatever you read.",
        "Distance chain: 73,481 m minus the 2000 m launch = 71,481 m of fiber. Minus 210 ft (64 m) of IFC = 71,417 m = 234,306 ft of OSP fiber. Divide by 1.013 for the 1.3% helix factor: 231,299 ft of cable. Sixteen reels to SC-866 add up to 218,297 ft from the case marks (5 of them installed descending). R-17 starts at 30,269 and counts down: 13,002 ft in is mark 17,267. P-918 leaves its riser at 17,403 and HH-H1 comes in at 17,163, so the break is about 136 ft into the conduit run toward HH-H1 (the crew found it at 150). Underground, no aerial allowance. Summing sixteen reels stacks the +/-1% mark tolerance: worst case about 2,200 ft over 218,297 ft. The running total gets you to the right reel; the recorded marks at P-918 and HH-H1 get you to the spot.",
        "Scale of the corrections: 71.5 km of fiber for 41.7 miles (67.1 km) of road. Slack loops, splice coils, risers, sag and the helix factor add 6.6% on this route, 2.7 miles. Treat the display as road and the splice trailer goes to P-979."
      ].join('\n\n'),
      ideal: { lambdas: [1550, 1310], pulseNs: 10000, rangeM: 160000, avgSec: 180, launch: true, strand: 3, ior: 1.4681, refinePulseNs: 1000 },
      farEndShot: false
    });
  })();

  const BS_SCENARIOS = S;
  globalThis.BS_SCENARIOS = BS_SCENARIOS;
  if (typeof module !== 'undefined' && module.exports) module.exports = BS_SCENARIOS;
})();
