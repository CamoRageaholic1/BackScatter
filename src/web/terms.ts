/**
 * The version of the terms of use: the Terms of use and Privacy sections of the Legal dialog (`#legal-terms`, `#legal-privacy`
 * in index.html) and the terms dialog the page asks a person to agree in (`#terms-gate`). The page asks again whenever this
 * changes, and `POST /v1/terms/accept` accepts only this version. Change the wording, change the version: `test/legal-terms.test.ts`
 * pins a hash of those texts per version and fails when the text moves without it. Use the date of the change (a second change
 * on one day: `.1`, `.2`).
 */
export const TERMS_VERSION = '2026-11-27';

/** The shape of a terms version: a date, with an optional same-day counter. */
export const TERMS_VERSION_RE = /^\d{4}-\d{2}-\d{2}(?:\.\d{1,2})?$/;
