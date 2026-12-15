/**
 * The administrator's people list and account changes (backbone step I9; the plan's sections C and E), behind the routes
 * under /v1/admin/people (scope admin, with a database). Each is audited by the route.
 *
 *  - The list: who has used the service (people by their sign-in, API keys by their key id), with the role worked out on
 *    their last request, the status, the day they were last seen and when the row was made. No trace, file, file name or
 *    statistics count comes back. An erased person shows as erased with no email, name, issuer or subject.
 *  - Turning an account off (disabled) or back on (active): admission reads the status on every request, so it takes
 *    effect on the next one (src/db/principals.ts), and an upload admitted just before stores nothing (PRINCIPAL_LOCK).
 *  - Erase: the account is refused from then on (status erased, which nothing turns back); its email, name, last sign-in
 *    day and terms agreement are forgotten; every trace it kept and every stored file only it used are deleted; its raw
 *    usage events are deleted. The daily usage totals stay, under the principal's id alone. The row itself stays, with the
 *    sign-in's issuer and subject (or the key's id), so the same sign-in is refused and not recorded again as someone new.
 *    The status is set first, in its own transaction, so no upload can add a trace after the deletion; an erase that
 *    stopped half way (the database or the disk failed) can be run again and finishes the job.
 *  - The no-key modes' shared owner (kind local) is not one person: it can be neither turned off nor erased (409
 *    no_key_owner). The route refuses an administrator's own account (409 cannot_change_self).
 *
 * Statements: src/db/sql.ts (PEOPLE_*, PERSON_*, USAGE_EVENTS_FORGET).
 */
import type { Db } from './db.js';
import type { PgTraceRepo } from './pg-trace-repo.js';
import * as SQL from './sql.js';

export type PersonStatus = 'active' | 'disabled' | 'erased';

/** One row of the people list, as the admin routes return it. */
export interface PersonOut {
  id: string;
  kind: 'person' | 'key' | 'local';
  /** A person: the sign-in's issuer and subject, the pair AUTH_ADMINS names. Null for a key, the no-key modes and an erased person. */
  issuer: string | null;
  subject: string | null;
  /** A key: the API key's id (k and 10 hex characters, never the key). Null otherwise. */
  key_id: string | null;
  email: string | null;
  name: string | null;
  role: string;
  role_source: string;
  status: PersonStatus;
  /** The last day (UTC) a request of theirs was let in, YYYY-MM-DD. */
  last_seen_day: string | null;
  created_at: string;
}

export type PersonRefusal = { ok: false; status: 404 | 409; code: 'person_not_found' | 'person_erased' | 'no_key_owner'; message: string };

interface Row {
  id: string;
  kind: string;
  issuer: string | null;
  subject: string | null;
  owner_key: string;
  email: string | null;
  display_name: string | null;
  role: string;
  role_source: string;
  status: string;
  last_seen_day: string | null;
  created_at: Date | string;
}

const NOT_FOUND: PersonRefusal = { ok: false, status: 404, code: 'person_not_found', message: 'No such person or key in this organization.' };
const NO_KEY_OWNER: PersonRefusal = {
  ok: false,
  status: 409,
  code: 'no_key_owner',
  message: 'This is the shared owner of the no-key modes (AUTH_MODE=local or lan), not one person: it cannot be turned off or erased. In that mode, DELETE /v1/me/traces deletes its traces.',
};
const ERASED: PersonRefusal = { ok: false, status: 409, code: 'person_erased', message: 'This account was erased; it stays turned off.' };

function out(r: Row): PersonOut {
  const erased = r.status === 'erased';
  const kind = r.kind === 'person' || r.kind === 'key' ? r.kind : 'local';
  return {
    id: r.id,
    kind,
    issuer: kind === 'person' && !erased ? r.issuer : null,
    subject: kind === 'person' && !erased ? r.subject : null,
    key_id: kind === 'key' ? r.owner_key : null,
    email: erased ? null : r.email,
    name: erased ? null : r.display_name,
    role: r.role,
    role_source: r.role_source,
    status: r.status as PersonStatus,
    last_seen_day: erased ? null : r.last_seen_day,
    created_at: new Date(r.created_at).toISOString(),
  };
}

/** The organization's people and keys, newest first, at most `limit`; with `status`, only those. And the totals per status. */
export async function listPeople(db: Db, orgId: string, o: { limit: number; status?: PersonStatus }): Promise<{ people: PersonOut[]; totals: Record<PersonStatus, number> }> {
  const { rows } = await db.query<Row>(SQL.PEOPLE_LIST, [orgId, o.limit, o.status ?? null]);
  const { rows: t } = await db.query<{ status: string; n: number | string }>(SQL.PEOPLE_TOTALS, [orgId]);
  const totals: Record<PersonStatus, number> = { active: 0, disabled: 0, erased: 0 };
  for (const r of t) if (r.status in totals) totals[r.status as PersonStatus] = Number(r.n);
  return { people: rows.map(out), totals };
}

/** Turn an account off (disabled) or back on (active). */
export async function setPersonStatus(db: Db, orgId: string, id: string, status: 'active' | 'disabled'): Promise<{ ok: true; person: PersonOut; changed: boolean } | PersonRefusal> {
  return db.transaction(async (tx) => {
    const { rows } = await tx.query<Row>(SQL.PERSON_LOCK, [orgId, id]);
    const r = rows[0];
    if (!r) return NOT_FOUND;
    if (r.kind === 'local') return NO_KEY_OWNER;
    if (r.status === 'erased') return ERASED;
    if (r.status !== status) await tx.query(SQL.PERSON_STATUS, [orgId, id, status]);
    return { ok: true as const, person: out({ ...r, status }), changed: r.status !== status };
  });
}

/** Erase an account (the header). `orgSlug` names the organization to the trace store. */
export async function erasePerson(
  db: Db,
  repo: PgTraceRepo,
  org: { id: string; slug: string },
  id: string,
): Promise<{ ok: true; person: PersonOut; deleted: { traces: number; files: number; usage_events: number } } | PersonRefusal> {
  const marked = await db.transaction(async (tx) => {
    const { rows } = await tx.query<Row>(SQL.PERSON_LOCK, [org.id, id]);
    const r = rows[0];
    if (!r) return NOT_FOUND;
    if (r.kind === 'local') return NO_KEY_OWNER;
    await tx.query(SQL.PERSON_ERASE, [org.id, id]);
    return r;
  });
  if ('ok' in marked) return marked;
  const t = await repo.deleteAllOf(org.slug, id);
  // after the flushes under way, whose snapshot may predate the erase (src/db/sql.ts USAGE_FLUSH)
  const ev = await db.transaction(async (tx) => {
    await tx.query(SQL.USAGE_FORGET_LOCK, [org.id]);
    return tx.query(SQL.USAGE_EVENTS_FORGET, [org.id, id]);
  });
  return { ok: true, person: out({ ...marked, status: 'erased' }), deleted: { traces: t.traces, files: t.files, usage_events: ev.rowCount } };
}
