/**
 * Who a stored trace belongs to, as the trace store sees it (docs: the backbone plan, section A).
 *
 * `ownerKey` is the owner id the store has always used: the API key's id (`k` and 10 hex), `anon` in the no-key modes,
 * or the signed-in account's id from the gate (src/http/gate.ts). It names the PERSIST_DIR folder, so it must not change
 * for an existing key or account. `orgId` is the organization; until the database step there is one, `default`, and the
 * memory store refuses any other (src/trace-repo.ts), so a second organization cannot quietly share one owner namespace.
 */
export interface Principal {
  readonly orgId: string;
  readonly ownerKey: string;
}

/** The one organization a deployment without a database has. */
export const DEFAULT_ORG_ID = 'default';

/** The store's owner id pattern (src/store.ts): lower-case letters, digits, '_' and '-', at most 40. */
const OWNER_KEY_RE = /^[a-z0-9_-]{1,40}$/;

export function isOwnerKey(v: unknown): v is string {
  return typeof v === 'string' && OWNER_KEY_RE.test(v);
}

/** The principal for an owner id. Throws on an owner id the store would refuse: a caller bug, never user input. */
export function principalFor(ownerKey: string, orgId: string = DEFAULT_ORG_ID): Principal {
  if (!isOwnerKey(ownerKey)) throw new Error('invalid owner key');
  if (!isOwnerKey(orgId)) throw new Error('invalid organization id');
  return Object.freeze({ orgId, ownerKey });
}
