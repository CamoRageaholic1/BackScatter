/**
 * Labels: a person says what an event is after the engine has read it. The engine reads an event from
 * the trace (reflective or not, how much loss); a person often knows more: that a non-reflective event is
 * an APC connector at a patch panel, that the first connector is the end of the launch cable, that a spike
 * is a ghost. A label changes what the event is graded against and how the rest of the analysis uses it:
 *
 *   launch    the end of the launch cable: the launch offset for locating, graded as a connector
 *   patch     a connector / patch: graded against the connector limit (0.75 dB), matched only to patch
 *             points and the FDP when calibrating against the as-built
 *   splice    graded against the splice limit (0.3 dB), matched only to splice cases
 *   splitter  known plant: not a fault candidate
 *   bend      a real loss that is not a splice or connector: stays a fault candidate, never a calibration point
 *   fault     the fault: find_fault uses it (the automatic pick becomes an alternative)
 *   end       the far end of the fiber: events past it are beyond the end
 *   ghost     not a real event: ignored by the fault pick and calibration
 *
 * The measured values (loss, reflectance, position) never change. Labels are applied to a copy of the
 * analysis, so clearing a label restores the engine's reading exactly.
 */
import type { AnalyzedTrace, EventRole, TraceEvent, TraceEventType } from '../contract.js';
import { fmtDist } from '../units.js';
import { isReflective } from './reflection.js';

export const EVENT_ROLES: readonly EventRole[] = ['launch', 'patch', 'splice', 'splitter', 'bend', 'fault', 'end', 'ghost'];

export const ROLE_LABEL: Record<EventRole, string> = {
  launch: 'launch cable end',
  patch: 'connector / patch',
  splice: 'splice',
  splitter: 'splitter',
  bend: 'bend',
  fault: 'break / fault',
  end: 'far end',
  ghost: 'not real (ghost)',
};

export type Labels = Record<string, EventRole>;

export const EVENT_ID_RE = /^[a-z]{2,8}-\d{1,5}$/;

export function isRole(x: unknown): x is EventRole {
  return typeof x === 'string' && (EVENT_ROLES as readonly string[]).includes(x);
}

/** The labels object from untrusted input (persisted meta), keeping only well-formed entries. */
export function cleanLabels(x: unknown): Labels {
  const out: Labels = {};
  if (!x || typeof x !== 'object' || Array.isArray(x)) return out;
  for (const [k, v] of Object.entries(x as Record<string, unknown>)) if (EVENT_ID_RE.test(k) && isRole(v)) out[k] = v;
  return out;
}

const measured = (e: TraceEvent): TraceEventType => (isReflective(e) ? 'reflective' : 'nonreflective');

function eventsById(t: AnalyzedTrace): Map<string, TraceEvent> {
  const m = new Map<string, TraceEvent>();
  for (const e of [...(t.events ?? []), ...(t.sorEvents ?? []), ...(t.engineEvents ?? [])]) if (e && !m.has(e.id)) m.set(e.id, e);
  return m;
}

/** Problems with a set of labels on this trace (empty when they can be applied). */
export function validateLabels(t: AnalyzedTrace, labels: Labels): string[] {
  const problems: string[] = [];
  const byId = eventsById(t);
  const one: Partial<Record<EventRole, TraceEvent>> = {};
  for (const [id, role] of Object.entries(labels)) {
    const e = byId.get(id);
    if (!e) {
      problems.push(`There is no event ${id} on this trace.`);
      continue;
    }
    if (!isRole(role)) {
      problems.push(`${id}: "${String(role)}" is not one of ${EVENT_ROLES.join(', ')}.`);
      continue;
    }
    if (e.type === 'front') problems.push(`${id} is the OTDR front panel; it cannot be labeled.`);
    if (role === 'launch' || role === 'end' || role === 'fault') {
      if (one[role]) problems.push(`Only one event can be the ${ROLE_LABEL[role]} (${one[role]!.id} and ${id}).`);
      else one[role] = e;
    }
  }
  const { launch, end, fault } = one;
  // The end of the launch cable: the labeled one, else the analysis's own (unless a person labeled that event as something else).
  // The fault and the far end must be past it: anything inside the launch cable is not part of the fiber under test and is ignored.
  if (!launch && t.launch?.detected && typeof t.launch.xM === 'number' && t.launch.xM > 0) {
    const lx = t.launch.xM;
    const engineLaunch = [...byId.values()].find((e) => e.type === 'launch' && Math.abs(e.xM - lx) < 1);
    const relabeled = engineLaunch ? labels[engineLaunch.id] : undefined;
    if (!(relabeled && relabeled !== 'launch')) {
      const inside = (what: string, e: TraceEvent) =>
        `The ${what} (${e.id}) is at ${fmtDist(e.xM)}, inside the launch cable: this trace is taken to start at ${fmtDist(lx)}. ` +
        `If the event there is not the end of a launch cable, label it as what it is (a patch, for example) first, then label the ${what}.`;
      if (fault && !(fault.xM > lx)) problems.push(inside('fault', fault));
      if (end && !(end.xM > lx)) problems.push(inside('far end', end));
    }
  }
  if (launch && end && !(launch.xM < end.xM)) problems.push(`The launch cable end (${launch.id}) must come before the far end (${end.id}).`);
  if (launch && fault && !(fault.xM > launch.xM)) problems.push(`The fault (${fault.id}) must be past the end of the launch cable (${launch.id}).`);
  if (end && fault && fault.xM > end.xM + 0.5) problems.push(`The fault (${fault.id}) is past the far end (${end.id}).`);
  return problems;
}

/**
 * The analysis with labels applied (a copy; `t` is not changed). Assumes validateLabels passed; labels
 * for events that are not on the trace are ignored.
 */
export function applyLabels(t: AnalyzedTrace, labels: Labels | undefined | null): AnalyzedTrace {
  const entries = Object.entries(labels ?? {}).filter(([, r]) => isRole(r));
  if (!entries.length) return t;
  const lab = new Map(entries);
  const byId = eventsById(t);
  const launchId = entries.find(([, r]) => r === 'launch')?.[0];
  const endId = entries.find(([, r]) => r === 'end')?.[0];
  const endEv = endId ? byId.get(endId) : undefined;
  const tolEnd = Math.max(2 * (t.meta?.spacingM || 0), 1);

  const relabel = (e: TraceEvent): TraceEvent => {
    const role = lab.get(e.id);
    let type = e.type;
    let flags = e.flags ?? [];
    if (role) {
      flags = [...flags.filter((f) => f !== 'user-label'), 'user-label'];
      if (role === 'launch') type = 'launch';
      else if (role === 'end') type = 'end';
      else if (role === 'splitter') type = 'splitter';
      else if (role === 'ghost') flags = [...new Set([...flags, 'possible-ghost', 'ignored'])];
      else if (role !== 'fault' && (type === 'launch' || type === 'end' || type === 'splitter')) type = measured(e);
    } else {
      // Another event is the launch / end now: this one is what it measured as.
      if (launchId && type === 'launch') type = measured(e);
      if (endEv && type === 'end' && e.id !== endId) type = measured(e);
    }
    if (endEv && e.id !== endId && e.xM > endEv.xM + tolEnd && !flags.includes('beyond-end')) flags = [...flags, 'beyond-end'];
    const out: TraceEvent = { ...e, type, flags };
    if (role) out.role = role;
    else delete out.role;
    return out;
  };

  const next: AnalyzedTrace = {
    ...t,
    events: (t.events ?? []).map(relabel),
    sorEvents: (t.sorEvents ?? []).map(relabel),
    engineEvents: (t.engineEvents ?? []).map(relabel),
    labels: entries
      .filter(([id]) => byId.has(id))
      .map(([id, role]) => ({ eventId: id, role, engineType: byId.get(id)!.type, xM: byId.get(id)!.xM }))
      .sort((a, b) => a.xM - b.xM),
  };
  if (launchId && byId.has(launchId)) {
    const le = byId.get(launchId)!;
    next.launch = { detected: true, xM: le.xM, note: `Set by hand: ${le.id} is the end of the launch cable.` };
  } else if (t.launch?.detected && t.launch.xM !== null) {
    // The engine's launch event was labeled as something else: no launch cable unless one is marked.
    const engineLaunch = [...byId.values()].find((e) => e.type === 'launch' && Math.abs(e.xM - (t.launch.xM as number)) < 1);
    if (engineLaunch && lab.has(engineLaunch.id)) next.launch = { detected: false, xM: null, note: `${engineLaunch.id} was labeled ${ROLE_LABEL[lab.get(engineLaunch.id)!]}, so no launch cable is assumed; label the launch cable end if there is one.` };
  }
  if (endEv) next.endM = endEv.xM;
  return next;
}

/** One line naming the labels, for answers and notes: "Marked by hand: sor-2 launch cable end, sor-5 connector / patch." */
export function labelsNote(t: AnalyzedTrace): string | null {
  const l = t.labels ?? [];
  if (!l.length) return null;
  return `Marked by hand: ${l.map((x) => `${x.eventId} at ${fmtDist(x.xM)} as ${ROLE_LABEL[x.role]}${x.engineType !== x.role ? ` (engine: ${x.engineType})` : ''}`).join('; ')}.`;
}
