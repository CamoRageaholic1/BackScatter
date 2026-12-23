/**
 * What an event row says, from its checks: PASS only when every check of it was graded and passed; one FAIL makes it FAIL; else it is
 * not graded (a loss left ungraded over its limit, never read, or read as a gain: a check mark would vouch for it). A row without
 * checks says nothing. This is the one rule behind the fiber PDF and the events CSV. The page has the same one (rowResult in
 * src/web/static/app.js); test/row-result.test.ts holds the two together. Display only: no check, grade or verdict comes from here.
 */
import type { ReportCheck, ReportEvent } from './types.js';

export type RowResult = 'pass' | 'fail' | 'not graded' | null;

export function rowResult(checks: ReadonlyArray<Pick<ReportCheck, 'pass'>>): RowResult {
  if (!checks.length) return null;
  if (checks.some((c) => c?.pass === false)) return 'fail';
  return checks.every((c) => c?.pass === true) ? 'pass' : 'not graded';
}

/** A report row: a result given beside the checks can fail the row, and stands alone only where there is no check. */
export function eventResult(e: Pick<ReportEvent, 'checks' | 'pass'> | null | undefined): RowResult {
  if (e?.pass === false) return 'fail';
  return rowResult(Array.isArray(e?.checks) ? e.checks : []) ?? (e?.pass === true ? 'pass' : null);
}
