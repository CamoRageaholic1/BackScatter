/**
 * A level above 0 dB does not fit the format: a sample is 0 to 65,535 steps below 0 dB, and some OTDRs store what lies above it modulo
 * 65,536. With 0.001 dB a step, +0.4 dB then reads as -65.136 dB, a hole in the middle of a good fiber.
 *
 * A noise floor can truly lie near -65 dB, so a low stretch is turned back only when everything about it says turn-over:
 *  - every sample of it is within ROOM_DB of a full turn, so that it reads as a little above 0 dB;
 *  - it is entered from a sample near 0 dB, or from a strong signal in the first rise or when it is no longer than a reflection (never
 *    from nowhere: the first sample can be a fill value), and left beside a sample near 0 dB, at most ROOM_DB from where the turned level ends;
 *  - the signal then goes on. After an echo in a floor the floor or the end of the record comes at once (`apart` samples), after a turn-over the
 *    fiber goes on.
 */
const ROOM_DB = 12, ENTERED_FROM_DB = -15, NEAR_ZERO_DB = -3;

/** Turns the samples back in place; returns how many. `turnDb`: 65,536 steps in dB. `apart`: longer than a reflection with its tail, in samples. */
export function undoTurnover(y: Float32Array, turnDb: number, apart: number): number {
  const n = y.length, half = -turnDb / 2;
  let turned = 0;
  // from the far end: a stretch followed closely by another one stands or falls with it
  let nextStart = n, nextOk = false;
  for (let j = n - 1; j >= 0; j--) {
    if (y[j] > half) continue;
    let i = j, top = -Infinity;
    for (; i >= 0 && y[i] <= half; i--) if (y[i] > top) top = y[i];
    i++;
    const last = y[j] + turnDb, right = j + 1 < n ? y[j + 1] : -Infinity;
    // (a stretch already turned back starts with a level above 0 dB: its first sample is a neighbour like any other)
    const ok: boolean = top + turnDb <= ROOM_DB && i > 0 && y[i - 1] >= (i <= apart || j - i < apart / 4 ? ENTERED_FROM_DB : NEAR_ZERO_DB) && right >= NEAR_ZERO_DB && last - right <= ROOM_DB && (nextStart - j > apart || nextOk);
    if (ok) for (let k = i; k <= j; k++) { y[k] += turnDb; turned++; }
    nextStart = i; nextOk = ok;
    j = i;
  }
  return turned;
}
