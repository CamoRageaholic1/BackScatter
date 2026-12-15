/**
 * Roles for people signed in through the gate, and the scopes each gives (the backbone plan, section C).
 *
 *   viewer   read only
 *   member   the gate's scopes (AUTH_USER_SCOPES, by default read, locate and ask): the default for everyone
 *   admin    member plus `admin`
 *
 * `admin` is never in SCOPES (src/config.ts): that list is what an unscoped API key, the no-key modes and a signed-in
 * person get by default, so putting it there would make everyone an admin. A person is an admin only when
 * AUTH_ADMINS names them by the token's issuer and subject (or, for Google, by an email in a verified Workspace domain),
 * or when an Entra ID token carries the app role AUTH_ADMIN_ROLE. An API key is one only with an explicit `:admin`
 * (src/config.ts, parseKeyEntry). The role is worked out on every request from the signed token; nothing is cached.
 */
import type { Scope } from './config.js';
import type { PersonIdentity } from './principal.js';

export const ROLES = ['viewer', 'member', 'admin'] as const;
export type Role = (typeof ROLES)[number];

/** The scope only an admin holds. Never part of SCOPES, the default list. */
export const ADMIN_SCOPE = 'admin' as const;

/** Who AUTH_ADMINS names: a person by issuer and subject, or a Google account by its email (only with a verified Workspace domain). */
export type AdminRule = { kind: 'person'; issuer: string; subject: string } | { kind: 'google'; email: string };

export interface RoleSettings {
  admins: AdminRule[];
  /** The Entra app role (its value) that makes a person an admin; read from Entra ID tokens only (AUTH_PROXY=oidc). */
  adminAppRole: string | null;
  /** The role of everyone else. Never admin. */
  defaultRole: Exclude<Role, 'admin'>;
}

export const DEFAULT_ROLE_SETTINGS: RoleSettings = Object.freeze({ admins: [], adminAppRole: null, defaultRole: 'member' as const });

/**
 * Does Google itself vouch for this person's email and Workspace domain? Google's own ID token, or an IAP token for a
 * Google account (its subject starts `accounts.google.com:`). IAP also signs in Identity Platform users (another subject
 * prefix), whose email Google does not vouch for in the same way.
 */
function googleVouched(person: PersonIdentity): boolean {
  if (person.issuer === 'https://accounts.google.com') return true;
  return person.issuer === 'https://cloud.google.com/iap' && person.subject.startsWith('accounts.google.com:');
}

/** Where a role came from: AUTH_ADMINS (config), the Entra app role in the token (token), or AUTH_DEFAULT_ROLE (default). */
export type RoleSource = 'config' | 'token' | 'default';

/** This person's role, from the signed token and the configuration. */
export function roleOf(person: PersonIdentity, s: RoleSettings): Role {
  return roleAndSource(person, s).role;
}

/** This person's role and what gave it (the database records both, for the admin's list of people). */
export function roleAndSource(person: PersonIdentity, s: RoleSettings): { role: Role; source: RoleSource } {
  for (const a of s.admins) {
    if (a.kind === 'person' && a.issuer === person.issuer && a.subject === person.subject) return { role: 'admin', source: 'config' };
    // An email names a Google account only when Google vouches for both the email and the Workspace domain (hd).
    if (a.kind === 'google' && googleVouched(person) && person.org.kind === 'google_domain' && person.email === a.email) return { role: 'admin', source: 'config' };
  }
  // App role values are compared exactly, as Entra issues them: a role spelled in another case is another role.
  if (s.adminAppRole && person.roles.includes(s.adminAppRole)) return { role: 'admin', source: 'token' };
  return { role: s.defaultRole, source: 'default' };
}

/** The scopes a role gives, from the scopes a member has (AUTH_USER_SCOPES). A viewer never gets more than a member. */
export function scopesForRole(role: Role, member: readonly Scope[]): Scope[] {
  if (role === 'viewer') return member.filter((x) => x === 'read');
  if (role === 'admin') return [...member.filter((x) => x !== ADMIN_SCOPE), ADMIN_SCOPE];
  return member.filter((x) => x !== ADMIN_SCOPE);
}
