/**
 * GET /.well-known/security.txt (RFC 9116): where to report a security problem. Public by design: with the
 * page shell, its brand and font files, the favicon and /healthz, the only paths that need no credential
 * (non-negotiable 6). Built once at startup from fixed text; only the Contact line (CONTACT_EMAIL, checked at
 * startup) and the Canonical line (PUBLIC_URL) come from the configuration. No Policy line: the page's Security section sits behind the sign-in gate in
 * the EKS deploy, so the reporting guidance is written here as comments instead.
 */
import { DEFAULT_CONTACT_EMAIL, type Config } from '../config.js';

export const SECURITY_TXT_PATH = '/.well-known/security.txt';
/** The contact when CONTACT_EMAIL is unset; the page's Security section shows the same address (test/security-txt.test.ts). */
export const SECURITY_CONTACT = DEFAULT_CONTACT_EMAIL;
/**
 * RFC 9116 Expires: at most a year ahead. Move it forward, keeping it under a year away, before it gets
 * close: test/security-txt.test.ts fails 30 days before, and the server logs a warning at startup.
 */
export const SECURITY_TXT_EXPIRES = '2027-10-30T00:00:00.000Z';
const RENEW_MS = 30 * 24 * 3600_000;

export function securityTxt(config: Pick<Config, 'publicUrl' | 'legal'>): string {
  const lines = [
    '# BackScatteR security contact (RFC 9116).',
    '#',
    '# Found a security problem? Email the contact below with what you found, the steps to',
    '# reproduce it, and what an attacker could do with it. Please do not post it publicly',
    '# before it is fixed, and do not attach real trace files from a fiber plant: a made-up',
    '# file is enough. Stay within the access you were given while you look.',
    `Contact: mailto:${config.legal.contact}`,
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    'Preferred-Languages: en',
  ];
  if (config.publicUrl) lines.push(`Canonical: ${config.publicUrl}${SECURITY_TXT_PATH}`);
  return lines.join('\n') + '\n';
}

/** True when Expires is less than 30 days away, or past. */
export function securityTxtNeedsRenewal(now: number = Date.now()): boolean {
  return Date.parse(SECURITY_TXT_EXPIRES) - now < RENEW_MS;
}
