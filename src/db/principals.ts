/**
 * Admission (the backbone plan, section C, step I7): every authenticated request, before it reaches a route, finds its
 * principal's row in the database, creating it the first time (just in time), and is refused when that row is not
 * active. One indexed read per request; a write only on the first request of the day or when the display fields or the
 * role changed.
 *
 *  - Who: a person by the signed token's issuer and subject (src/principal.ts), never by an email, so the same email at
 *    Entra and at Google is two rows; an API key and the no-key modes by their owner id. Within the deployment's
 *    organization only.
 *  - status: `active` passes; `disabled` (an administrator turned the account off) and `erased` are refused with 403
 *    account_disabled on every route, whatever token or key the request carries. The status is read on every request,
 *    with no cache, so a change takes effect on the next request.
 *  - PEOPLE_MAX: a new person is recorded only while the organization has fewer person rows (whatever their status).
 *    Creations take one advisory lock per organization for their transaction, so two first sign-ins on two instances
 *    cannot both pass the count. API keys are not counted: API_KEYS bounds them, and a new key must work.
 *  - The role is worked out on every request from the token and the configuration (src/roles.ts) and recorded here only
 *    so an administrator can list it; the row's role never grants anything.
 *
 * Statements: src/db/sql.ts (ADMIT_*, PEOPLE_*, PRINCIPAL_CREATE, PRINCIPAL_SEEN).
 */
import type { Principal } from '../principal.js';
import type { Role, RoleSource } from '../roles.js';
import { cleanText } from '../tools/sanitize.js';
import type { Db } from './db.js';
import * as SQL from './sql.js';

/** What a request says about the principal besides who it is: shown to an administrator, never used to decide access. */
export interface AdmitInfo {
  email: string | null;
  name: string | null;
  role: Role;
  roleSource: RoleSource;
}

export type AdmitRefusal = { ok: false; status: 403; code: 'account_disabled' | 'people_limit_reached' | 'account_not_recorded'; message: string };
export type Admission = { ok: true; id: string; created: boolean } | AdmitRefusal;

interface AdmitRow {
  id: string;
  kind: string;
  status: string;
  email: string | null;
  display_name: string | null;
  role: string;
  role_source: string;
  seen_today: boolean;
}

/** The principals table's own limits (migrations/0001_init.sql). */
const ISSUER_MAX = 512;
const EMAIL_MAX = 320;
const NAME_MAX = 200;

/** A lone surrogate the token carried, written as UTF-8, comes back from the database as U+FFFD: replaced here the same way. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** A display field as the database stores it: cleaned (src/tools/sanitize.ts), whole characters, well formed; null when empty. */
function stored(v: string, max: number): string | null {
  return cleanText(v, max).replace(LONE_SURROGATE, '\uFFFD') || null;
}

/**
 * As `stored`, for a value that must never be cut (an email): the limit applies to the cleaned value, which NFKC can make
 * longer than the token's, and a value over it is not kept at all (null), never shortened with "...".
 */
function storedWhole(v: string, max: number): string | null {
  const c = stored(v, max * 4);
  return c !== null && Array.from(c).length <= max ? c : null;
}

const REFUSED = {
  disabled: { ok: false, status: 403, code: 'account_disabled', message: 'This account is turned off on this service. Ask the administrator.' },
  limit: { ok: false, status: 403, code: 'people_limit_reached', message: 'This service already has the most people it is set up for, so a new account cannot be added. Ask the administrator.' },
  unrecorded: { ok: false, status: 403, code: 'account_not_recorded', message: 'This sign-in does not say who the account is in a form this service can record (its issuer and subject), so it is refused. Ask the administrator.' },
} as const satisfies Record<string, AdmitRefusal>;

export interface PrincipalDirectoryOptions {
  db: Db;
  /** The organization's id in the database (orgs.id). */
  orgId: string;
  /** PEOPLE_MAX. */
  peopleMax: number;
}

export class PrincipalDirectory {
  private readonly db: Db;
  private readonly orgId: string;
  private readonly peopleMax: number;

  constructor(o: PrincipalDirectoryOptions) {
    if (!Number.isSafeInteger(o.peopleMax) || o.peopleMax < 1) throw new Error('principals: PEOPLE_MAX must be a positive whole number');
    this.db = o.db;
    this.orgId = o.orgId;
    this.peopleMax = o.peopleMax;
  }

  /** Find (or record) this request's principal, and say whether it may go on. Database errors are thrown (a DbError). */
  async admit(p: Principal, info: AdmitInfo): Promise<Admission> {
    if (p.kind === 'person') {
      const who = p.person;
      // The row's own checks: a person needs both, within the column limits. An ALB with no issuer pinned can sign in an
      // account whose header names none (outside production only); it cannot be recorded, so it is refused.
      if (!who || !who.issuer || !who.subject || who.issuer.length > ISSUER_MAX || who.subject.length > ISSUER_MAX) return REFUSED.unrecorded;
    }
    // As the row will hold them, so the comparison below matches the stored value and the row is not written again on
    // every request: an email too long for its column is not kept at all (never a cut address), a name is cut at whole
    // characters by cleanText.
    const email = info.email ? storedWhole(info.email, EMAIL_MAX) : null;
    const name = info.name ? stored(info.name, NAME_MAX) : null;
    let row = await this.find(p);
    let created = false;
    if (!row) {
      const made = await this.create(p, { email, name, role: info.role, roleSource: info.roleSource });
      if (made === 'limit') return REFUSED.limit;
      created = made;
      row = await this.find(p);
      // Neither found nor created: the owner id belongs to a principal of another kind. Cannot happen with the owner ids
      // the service gives (k..., u..., anon), so it is a fault, not a refusal.
      if (!row) throw new Error('principals: this principal could not be recorded');
    }
    if (row.kind !== p.kind) throw new Error('principals: the owner id belongs to a principal of another kind');
    if (row.status !== 'active') return REFUSED.disabled;
    if (!created && (!row.seen_today || row.email !== email || row.display_name !== name || row.role !== info.role || row.role_source !== info.roleSource)) {
      await this.db.query(SQL.PRINCIPAL_SEEN, [this.orgId, row.id, email, name, info.role, info.roleSource]);
    }
    return { ok: true, id: row.id, created };
  }

  private async find(p: Principal): Promise<AdmitRow | null> {
    const { rows } = p.kind === 'person' ? await this.db.query<AdmitRow>(SQL.ADMIT_PERSON, [this.orgId, p.person!.issuer, p.person!.subject]) : await this.db.query<AdmitRow>(SQL.ADMIT_OWNER_KEY, [this.orgId, p.ownerKey]);
    return rows[0] ?? null;
  }

  /** Record a principal seen for the first time: true when this call made the row, false when another got there first. */
  private async create(p: Principal, info: { email: string | null; name: string | null; role: Role; roleSource: RoleSource }): Promise<boolean | 'limit'> {
    const params = [this.orgId, p.kind, p.person?.issuer ?? null, p.person?.subject ?? null, p.ownerKey, info.email, info.name, info.role, info.roleSource];
    if (p.kind !== 'person') {
      const { rows } = await this.db.query<{ id: string }>(SQL.PRINCIPAL_CREATE, params);
      return rows.length === 1;
    }
    return this.db.transaction(async (tx) => {
      await tx.query(SQL.PEOPLE_LOCK, [this.orgId]);
      // Under the lock: the same person recorded meanwhile by another instance is not a new person.
      const again = await tx.query<AdmitRow>(SQL.ADMIT_PERSON, [this.orgId, p.person!.issuer, p.person!.subject]);
      if (again.rows.length) return false;
      const { rows: counted } = await tx.query<{ n: number }>(SQL.PEOPLE_COUNT, [this.orgId]);
      if (Number(counted[0]?.n ?? 0) >= this.peopleMax) return 'limit' as const;
      const { rows } = await tx.query<{ id: string }>(SQL.PRINCIPAL_CREATE, params);
      return rows.length === 1;
    });
  }
}
