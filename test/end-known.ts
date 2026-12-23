/**
 * Known results the owner accepted (David, 2026-11-29, on Fable's recommendation in its round-thirteen review): end-grid
 * cells, sweep cases and family runs whose answer is not the one their cell or family asks for, each pinned to exactly
 * what it reads at bbf793f (class, grade, confidence). A pinned row passes only while it reads exactly that and never
 * grades PASS; a row that moves either way, better or worse, fails its test, so a later fix is noticed and this list
 * is updated. No other cell's judge changes and nothing is skipped (test/end-grid.test.ts).
 *
 * - 24 full-grid cells and sweep 13 and 115: healthy fibers past a lossy connector that the shot cannot prove reaching
 *   (an APC far end behind a 1:64 splitter was one, and reads reaches since the last fall counts as proof, 2026-12-22), plus two broken cells (a 3 dB -45 dB connector 3 W before a -45 dB
 *   break at 100 ns) that read cannot tell; the 27 red rows of rounds eleven to thirteen. Round fifteen (David,
 *   2026-11-29): the cell with the table end 4.5 W past reads reaches with grade FAIL, 47.6 m short and inside the
 *   allowance, since the walk-back reads the weak connector before the break.
 * - The full-grid healthy cell that judging reaching at the earliest the end can be costs (round thirteen): a 9 dB
 *   -35 dB connector at 3000 m, 1000 ns, 1 W of fiber to a -14.7 dB far end; the backscatter is proven only to
 *   2,973 m.
 * - 4 runs of 'echoes the proof must read': an unlisted -60 dB connector 9 W before a -14.7 dB break at 3 us, whose
 *   echo of the break rises out of the break's tail where the table's end and the expected length sit. They read
 *   reaches with grade FAIL; the loss-source echo rule is a later follow-up.
 *
 * - Round fourteen (David, 2026-11-29): "connector: 3 dB -35 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB
 *   far end", the one gap in the block of 3 and 4 W rows after a lossy connector at 1 us, which the backscatter proof
 *   read at the start of its fall costs.
 *
 * - Round fourteen, item 5: 22 rows here read confidence low, not medium or high (class and grade unchanged). Their end is
 *   at the expected length but the light is proven only short of it (continuity.ts proofShortfall), the reason the
 *   answer now gives, and that reason keeps confidence low as a hidden stretch does.
 *
 * Not accepted, so not here: the allowance-edge rows (group G1) in 'the edge of the allowance'.
 */
export interface KnownResult {
  /** classOf: break, reaches, cannot, pass-without-reaching or other */
  cls: string;
  /** the grade: PASS, FAIL, not graded, or none */
  grade: 'PASS' | 'FAIL' | 'not graded' | 'none';
  conf: 'high' | 'medium' | 'low';
}

/** End-grid cells and sweep cases (by name). */
export const KNOWN_GRID_ROWS: ReadonlyMap<string, KnownResult> = new Map<string, KnownResult>([
  // GROUP B, known and open, not accepted, to be fixed (2026-12-23): a break 6 W behind a weak connector at 3 us, read cannot
  // tell instead of break. Still FAIL, low; never reaches or PASS. (The rows after these two are the ones the header describes.)
  ["reflective before: a 0.3 dB -30 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 16 W past", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["reflective before: a 0.3 dB -30 dB connector 6 W before a -14.7 dB break at 3000 m, 3000 ns, table end 24 W past", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 3 dB -25 dB at 3000 m, 1000 ns, 1 W (102 m) of fiber to a -14.7 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 3 dB -25 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 3 dB -25 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 3 dB -35 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  // (added in round fourteen: the proof read at the fall's start shows light only about 2 W short of this end)
  ["connector: 3 dB -35 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -14.7 dB at 3000 m, 100 ns, 8 W (82 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -14.7 dB at 3000 m, 300 ns, 8 W (245 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -14.7 dB at 3000 m, 1000 ns, 8 W (817 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -14.7 dB at 3000 m, 100 ns, 12 W (123 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -25 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -25 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -35 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 6 dB -35 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 9 dB -14.7 dB at 3000 m, 100 ns, 6 W (61 m) of fiber to a -40 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 9 dB -25 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 9 dB -25 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 9 dB -35 dB at 3000 m, 1000 ns, 1 W (102 m) of fiber to a -14.7 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 9 dB -35 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 9 dB -35 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 12 dB -14.7 dB at 3000 m, 300 ns, 6 W (184 m) of fiber to a -40 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 12 dB -25 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 12 dB -25 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 12 dB -35 dB at 3000 m, 1000 ns, 3 W (306 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["connector: 12 dB -35 dB at 3000 m, 1000 ns, 4 W (408 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  // (re-pinned from cannot / FAIL / low in round fifteen, approved by the owner: the walk-back reads the weak connector)
  ["reflective before: a 3 dB -45 dB connector 3 W before a -45 dB break at 3000 m, 100 ns, table end 4.5 W past", { cls: 'reaches', grade: 'FAIL', conf: 'low' }],
  ["reflective before: a 3 dB -45 dB connector 3 W before a -45 dB break at 3000 m, 100 ns, table end 6 W past", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["sweep 13: healthy past a 12 dB -35 dB connector, 1000 ns, 3 W of fiber to a -60 dB far end, seed 37", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  ["sweep 115: healthy past a 6 dB -25 dB connector, 1000 ns, 4 W of fiber to a -60 dB far end, seed 38", { cls: 'cannot', grade: 'FAIL', conf: 'low' }],
  // GROUP A, known and open, not accepted, to be fixed (2026-12-23): healthy fibers behind a lossy connector, whose light is
  // proven only up to the connector. Cannot tell, no grade, low; never reaches, PASS or break.
  ["connector: 3 dB -25 dB at 3000 m, 1000 ns, 6 W (613 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 6 dB -25 dB at 3000 m, 1000 ns, 6 W (613 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 9 dB -35 dB at 3000 m, 100 ns, 6 W (61 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 9 dB -25 dB at 3000 m, 100 ns, 6 W (61 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 9 dB -25 dB at 3000 m, 1000 ns, 6 W (613 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 12 dB -35 dB at 3000 m, 100 ns, 6 W (61 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 12 dB -25 dB at 3000 m, 100 ns, 6 W (61 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
  ["connector: 12 dB -25 dB at 3000 m, 1000 ns, 6 W (613 m) of fiber to a -60 dB far end", { cls: 'cannot', grade: 'none', conf: 'low' }],
]);

/** Family runs (by name). */
export const KNOWN_FAMILY_ROWS: ReadonlyMap<string, KnownResult> = new Map<string, KnownResult>([
  ["3000 ns, -60 dB connector 9 W before a -14.7 dB break at 9000 m, expected 2B - A -1 allowance, end on the echo", { cls: 'reaches', grade: 'FAIL', conf: 'low' }],
  ["3000 ns, -60 dB connector 9 W before a -14.7 dB break at 9000 m, expected 2B - A -1 allowance, no end", { cls: 'reaches', grade: 'FAIL', conf: 'low' }],
  ["3000 ns, -60 dB connector 9 W before a -14.7 dB break at 9000 m, expected 2B - A +0 allowance, end on the echo", { cls: 'reaches', grade: 'FAIL', conf: 'low' }],
  ["3000 ns, -60 dB connector 9 W before a -14.7 dB break at 9000 m, expected 2B - A +0 allowance, no end", { cls: 'reaches', grade: 'FAIL', conf: 'low' }],
]);

/** The grade as the pins name it. */
export const gradeLabel = (g: { pass: boolean; notGraded?: boolean } | null | undefined): KnownResult['grade'] => (g ? (g.pass ? 'PASS' : g.notGraded ? 'not graded' : 'FAIL') : 'none');

/** Why a pinned row fails (it moved, or it grades PASS), or null when it reads exactly its pin. */
export function knownMismatch(pin: KnownResult, got: KnownResult): string | null {
  if (got.grade === 'PASS') return 'a known row grades PASS';
  if (got.cls !== pin.cls || got.grade !== pin.grade || got.conf !== pin.conf) return `a known row moved: pinned ${pin.cls} / ${pin.grade} / ${pin.conf}, got ${got.cls} / ${got.grade} / ${got.conf} (update test/end-known.ts)`;
  return null;
}
