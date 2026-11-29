-- The terms of use version a person agreed to (principals.terms_version) may now hold '+' and up to 48 characters: the page
-- records versions such as 2026-11-27+a1b2c3d4 (the date of the terms and a digest of their text). 0001 allowed only
-- letters, digits, '.', '_' and '-', up to 40, so recording one of those would be refused. Nothing writes the column yet,
-- so no row has to change; the old check only ever let through values the new one accepts.
ALTER TABLE principals DROP CONSTRAINT principals_terms_version_check;
ALTER TABLE principals ADD CONSTRAINT principals_terms_version_check CHECK (terms_version IS NULL OR terms_version ~ '^[A-Za-z0-9._+-]{1,48}$');
