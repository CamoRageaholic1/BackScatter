/**
 * Who is asking, and whose traces they reach (the backbone plan, sections A and C).
 *
 * `ownerKey` is the owner id the store has always used: the API key's id (`k` and 10 hex), `anon` in the no-key modes,
 * or the signed-in account's id from the gate (src/http/gate.ts). It names the PERSIST_DIR folder, so it must not change
 * for an existing key or account. `orgId` is the organization; until the database step there is one, `default`, and the
 * memory store refuses any other (src/trace-repo.ts), so a second organization cannot quietly share one owner namespace.
 * The trace store reads only those two fields.
 *
 * A person (signed in through the gate) is keyed by `issuer` and `subject` from the signed token, never by an email; the
 * organization claim and the Entra app roles are the inputs for mapping the person to an organization and a role later
 * (with one organization they are carried, not acted on). An API key and the no-key modes have neither.
 */
import type { GateOrg, GateUser } from './http/gate.js';

export type PrincipalKind = 'person' | 'key' | 'local';

export interface Principal {
  readonly orgId: string;
  readonly ownerKey: string;
  /** person: signed in through the gate; key: an API key; local: the no-key modes, the CLI, MCP over stdio and the eval. */
  readonly kind: PrincipalKind;
  /** person only: the identity, from the signed token (GateUser.issuer, GateUser.subject). */
  readonly person?: PersonIdentity;
}

export interface PersonIdentity {
  readonly issuer: string;
  readonly subject: string;
  readonly org: GateOrg;
  readonly roles: readonly string[];
  readonly guest: boolean;
}

/** The one organization a deployment without a database has. */
export const DEFAULT_ORG_ID = 'default';

/** The store's owner id pattern (src/store.ts): lower-case letters, digits, '_' and '-', at most 40. */
const OWNER_KEY_RE = /^[a-z0-9_-]{1,40}$/;

export function isOwnerKey(v: unknown): v is string {
  return typeof v === 'string' && OWNER_KEY_RE.test(v);
}

/** A principal with no person behind it (an API key, or `local`). Throws on an owner id the store would refuse: a caller bug, never user input. */
export function principalFor(ownerKey: string, opts: { kind?: Exclude<PrincipalKind, 'person'>; orgId?: string } = {}): Principal {
  const orgId = opts.orgId ?? DEFAULT_ORG_ID;
  if (!isOwnerKey(ownerKey)) throw new Error('invalid owner key');
  if (!isOwnerKey(orgId)) throw new Error('invalid organization id');
  return Object.freeze({ orgId, ownerKey, kind: opts.kind ?? 'local' });
}

/** A person signed in through the gate. Their traces stay under the gate's id for them (GateUser.id), as before. */
export function personPrincipal(user: GateUser, orgId: string = DEFAULT_ORG_ID): Principal {
  if (!isOwnerKey(user.id)) throw new Error('invalid owner key');
  if (!isOwnerKey(orgId)) throw new Error('invalid organization id');
  if (!user.subject) throw new Error('a person needs a subject');
  const person: PersonIdentity = Object.freeze({ issuer: user.issuer, subject: user.subject, org: Object.freeze({ ...user.org }), roles: Object.freeze([...user.roles]), guest: user.guest });
  return Object.freeze({ orgId, ownerKey: user.id, kind: 'person', person });
}
