/**
 * The first event of a list, in its order, less than 1 m from a place: what `events.find((e) => Math.abs(e.xM - xM) < 1)` gives,
 * from an index by whole meters. The grade asks it several times for every section, and a trace can have 1,000 of each: walking
 * the list each time was more than half of the grade's time there (test/event-near.test.ts holds the two to the same answer).
 */
export function firstEventNear<E extends { xM: number }>(events: readonly E[]): (xM: number) => E | undefined {
  let byMeter: Map<number, number[]> | null = null;
  return (xM) => {
    if (!byMeter) {
      byMeter = new Map();
      for (let i = 0; i < events.length; i++) {
        const m = Math.floor(events[i].xM), there = byMeter.get(m);
        if (there) there.push(i); else byMeter.set(m, [i]);
      }
    }
    // (two places less than 1 m apart are in the same whole meter or in neighboring ones)
    const at = Math.floor(xM);
    let first = events.length;
    for (const m of [at - 1, at, at + 1]) for (const i of byMeter.get(m) ?? []) {
      if (i >= first) break;
      if (Math.abs(events[i].xM - xM) < 1) { first = i; break; }
    }
    return events[first];
  };
}
