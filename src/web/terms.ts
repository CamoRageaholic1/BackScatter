/**
 * The version of the terms of use: the Terms of use and Privacy sections of the Legal dialog (`#legal-terms`, `#legal-privacy`
 * in index.html) and the terms dialog the page asks a person to agree in (`#terms-gate`). The version the page shows and
 * `POST /v1/terms/accept` accepts is this one with the digest of the server's own Privacy text after a `+` (src/web/legal.ts,
 * termsVersionOf); the page asks again whenever either changes. Change the wording, change the version: `test/legal-terms.test.ts`
 * pins a hash of those texts per version and fails when the text moves without it. Use the date of the change (a second change
 * on one day: `.1`, `.2`).
 */
export const TERMS_VERSION = '2026-12-15';

/**
 * The shape of a terms version: a date, with an optional same-day counter, and the digest of this server's own Privacy
 * text after a `+` (src/web/legal.ts, termsVersionOf: 8 hex of what its settings fill in, so a change of setting that
 * changes what the Privacy section says is a new version), for example 2026-12-15+a1b2c3d4.
 */
export const TERMS_VERSION_RE = /^\d{4}-\d{2}-\d{2}(?:\.\d{1,2})?(?:\+[0-9a-f]{8})?$/;
