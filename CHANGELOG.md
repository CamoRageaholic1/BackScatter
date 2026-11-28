# Changelog

All notable changes to BackScatteR (`backscatter-api`) are written here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions are numbered like [Semantic Versioning](https://semver.org/). There is no written compatibility or deprecation policy yet, and some releases below added features in a patch number, so read "Changed" before upgrading ([docs/operations.md](docs/operations.md#upgrade-and-rollback)).

Entries come from `git log` and the tag messages. Upgrade notes are marked **Upgrade note**.

## [Unreleased]

### Security

- **Upgrade note:** a new scope, `admin`, for everything under `/v1/admin` (no routes there yet). It is never a default: an unscoped key, the no-key modes and everyone signed in lack it. An API key gets it only with an explicit suffix (`key:read+locate+ask+admin`, or `key:admin` alone). Before, an `API_KEYS` entry ending in `:admin` (or `:read+admin` and the like) was a key with every scope whose text included that suffix; it is now the key before the colon, with the scopes it names, so the full text answers 401 and the shorter one is an admin key. Check `API_KEYS` for such an entry before upgrading. At startup the service logs the admin keys by key id (never the key), and in production (`apikey` and `proxy` modes) an info line when nobody is an admin.
- Roles for people signed in through a gate: member (the default, `AUTH_USER_SCOPES`), viewer (`AUTH_DEFAULT_ROLE=viewer`, read only) and admin, named in `AUTH_ADMINS` by the signed token's issuer and subject (or `google:<email>` for a Google account in a verified Workspace domain) or by the Entra app role `AUTH_ADMIN_ROLE`. An Entra email never names an admin. **Upgrade note:** with `AUTH_MODE=proxy`, an `AUTH_ADMINS` entry the gate can never match is refused at startup (an entry for another tenant or an issuer the gate does not sign in with, `google:` without Google). Outside `proxy` the three settings are ignored, with a startup warning that names each. See [docs/auth.md](docs/auth.md#roles).

All of these close findings from the security reviews. Read **Upgrade note** items before upgrading: several refuse to start where an older version ran.

- **Upgrade note:** `ENVIRONMENT` unset with a `HOST` that is not a loopback address is now refused at startup (it used to run as `development`, with no production refusals and no HSTS, and say nothing). The Docker image, Compose and the EKS Deployment set `ENVIRONMENT=production` already and are not affected; a bare `npm start` with `HOST=0.0.0.0` (or any non-loopback address) now needs `ENVIRONMENT=production`, or `ENVIRONMENT=development` to keep running unprotected on purpose, which logs a warning. `.env.example` no longer sets `ENVIRONMENT=development`, so a copied file does not defeat the check.
- **Upgrade note:** `ALLOW_INSECURE=true` no longer unlocks `AGENT_ALLOW_NON_AWS` in production (that setting is now always refused in production), so one switch cannot turn sign-in off and loosen the AI endpoint. `ALLOW_INSECURE` still allows `AUTH_MODE=disabled` in production and skips the Host check, and the service now logs a `PROTECTION OFF:` line for each at startup. A production deployment that used `ALLOW_INSECURE=true` with `AGENT_ALLOW_NON_AWS=true` is refused.
- **Upgrade note:** in production the model client reaches only the provider's own host (`bedrock-mantle.<region>.api.aws`, or `api.anthropic.com`) or a host named in the new `AI_ALLOWED_HOSTS`, always over https. A production `ANTHROPIC_BASE_URL` (with `AI_PROVIDER=anthropic`) or `BEDROCK_MANTLE_BASE_URL` that points at any other host, such as a gateway or proxy, is refused until you list its host in `AI_ALLOWED_HOSTS`. Outside production nothing changes. Both clients re-check the address when they are built.
- **Upgrade note:** `AUTH_ALLOW_TEST_ENDPOINTS` and `AUTH_KEYS_URL` are refused in production in every `AUTH_MODE` (before, `AUTH_ALLOW_TEST_ENDPOINTS` alone was accepted, and `AUTH_KEYS_URL` was refused only with `proxy`). Remove them from production settings.
- **Upgrade note:** `AUTH_PROXY=alb` in production now needs `AUTH_ALB_ISSUER` and a new setting, `AUTH_ALB_CLIENT_ID` (the OIDC client ID on the listener rule), and refuses to start without either. The token's `client` value is checked against it. EKS: `deploy.sh` now writes `AUTH_ALB_CLIENT_ID` from the `clientID` in `oidc.env`, so re-running `./deploy.sh apply` is enough; `config.env` may not set it. Other ALB deployments must add it. Outside production both stay optional, and the startup log says they are off.
- **Upgrade note:** a Google issuer behind an ALB now needs `AUTH_ALLOWED_DOMAINS` or `AUTH_ALLOWED_EMAILS` (before, only the domain list counted). A Google-signed ALB token is also refused (`403 account_not_allowed`) at request time when neither list is set, even if no issuer was pinned (before, any Google account the ALB admitted got every scope).
- **Upgrade note:** behind an ALB, signing keys are fetched under a budget. Before a fetch is spent, the token's signer, issuer and client must be the pinned ones, so a token for another ALB, identity provider or client is refused as a failed sign-in with no fetch. A key the service already holds is always served, even when it is more than a day old and the budget is spent. One caller address may spend 2 fetches a minute and all callers together 8, with at most 32 cached keys and 32 remembered unknown key IDs (before: one fetch and one cache entry per random key ID, without limit). A key ID the key server answers 404 for is `401 signin_required` and counts toward the failed sign-in throttle (it was `503`). When the budget is spent, or the key server cannot be reached, answers 403 or returns something that is not a key, the answer is `503 auth_unavailable` with `Retry-After: 5`, which is not counted as a failed sign-in: the user retries. While an attacker keeps the whole minute's 8 fetches spent from several addresses, a real user whose token names a key ID the service has not seen yet keeps getting that 503; everyone with a key already held is unaffected.
- `AUTH_MODE=local` still accepts any private-range peer. It cannot tell this machine from a device on your network from inside a container, so the safeguard is publishing the port on `127.0.0.1` only (Compose does; `docker run -p 8080:8080` does not). The service now logs one info line at startup when it is in local mode on a non-loopback address (every container), telling you to check how the port is published, and [docs/auth.md](docs/auth.md) and [docs/docker.md](docs/docker.md) say so plainly. No setting changed.
- At startup the service logs the AI endpoint's host and, once each, warning lines that start with `PROTECTION OFF:` for sign-in disabled, the skipped Host check, `lan` mode, unset ALB pins, test switches, `AGENT_ALLOW_NON_AWS` and development mode on a reachable address. `/v1/status` is unchanged.
- **Upgrade note:** both model SDKs now refuse HTTP redirects. A redirect from the model endpoint (for example a gateway that answers 307) is an error instead of being followed with the request body, which holds file text, sent on to another origin. Point the base URL at the final address.
- Google is recognized as an ALB issuer by host name, so `https://accounts.google.com/`, `https://ACCOUNTS.google.com` and `:443` get the same allowlist requirement and the same verified-email and domain checks as the plain spelling.
- **Upgrade note:** in production `AI_ALLOWED_HOSTS` refuses loopback, link-local and unspecified addresses (`127.0.0.1`, `169.254.169.254` in any spelling, `localhost`), so the model client cannot be pointed at this machine or a cloud metadata address.

### Added

- The page asks each browser to agree to the terms of use before it can be used: a blocking dialog with a short summary, **Read the full terms** and **I agree**, in every auth mode. **I agree** calls the new `POST /v1/terms/accept` (scope `read`, current version only, `409 terms_outdated` otherwise), which writes a `terms_accept` audit record with `terms_version`; the page keeps the version in `bs-terms` and asks again when it changes. The terms now say agreement is by that click, not by use. Without a database this is a per-browser record plus the audit line, not enforced by the server, and API and MCP clients are not asked ([docs/data-handling.md](docs/data-handling.md#agreement-to-the-terms)).
- The warranty and limit-of-liability clauses are rewritten in plain words and set conspicuously (capital heading, larger bold type, a box): every warranty disclaimed by name (merchantability, fitness for a particular purpose, accuracy, non-infringement), indirect, incidental, special and consequential damages excluded, direct damages capped as before, the limits stated to cover negligence claims, and nothing limited that the law does not allow. Research-based wording; a lawyer must confirm it.
- A Cookies and browser storage section in the Legal dialog (by auth mode: this server sets and reads no cookie; behind a sign-in gate the gate and the account service set their own), listing the page's four storage keys, with **Reset saved choices** (clears the unit, theme and notice and applies the defaults at once). A slim storage notice bar with **Details** and **Got it** shows after the terms are accepted; it never blocks the page and is not a consent form.
- The result bar, the fault card, the whole-cable card, the fiber and cable PDFs and the last of the deterministic next steps (`/v1/ask`, MCP, the CLI) say that BackScatteR does not locate buried utilities and does not replace calling 811 before you dig.
- Until the terms are agreed the page sends only the status, the limit profiles and the agreement: a file dropped on the terms dialog or chosen in the file box is not uploaded, and no other request goes out (both senders check first).
- `PUT /v1/traces/:id/expected-length` keeps or forgets the expected length of a trace and nothing else (scope `read`, rate cost 1, one `expected_length` audit record per change, no grade, no ask, no model). The page uses it for each change of its length box when no grade is on screen, in place of a deterministic ask, which cost 5 rate tokens, wrote an `ask` audit record that read as a person asking about a fault, and, for a key without the ask scope, recorded a grade nobody asked for.
- Every reply that used an expected length says which: `expected_length_m` on the grade and `/v1/ask` replies and on each fiber of the `/v1/cable` reply, and the `x-expected-length-m` header (meters, or `none`) on the fiber PDF and CSV. CORS allows `PUT` and exposes the header.

### Changed

- The server keeps, per trace, the last expected length a person gave (`expected_length_m` on `POST /v1/ask`, `POST /v1/traces/:id/grade` or `POST /v1/cable`; `null` now clears it), and every verdict path uses it when the request carries none: the answer, the grade, the cable batch fiber by fiber, and the fiber and cable PDF and CSV. It comes back as `expected_length_m` with `GET /v1/traces/:id` and each `GET /v1/traces` row (a new optional field; nothing else changed shape), is audited as `expected_length` with the client address, like a label, survives a restart with `PERSIST_DIR`, and is never set by an MCP or agent tool. Before, a grade or a cable batch without the length could record a Pass over a break graded at the length, and a reload graded again without it ([docs/api.md](docs/api.md#the-expected-length-the-server-keeps)).

### Fixed

- A trace deleted (or expired, or deleted and the same file uploaded again, or replaced) while an ask or an AI second opinion runs is not sent to the AI service again: no tool result about it and no picture of it goes out after the delete, and the reply is the fallback ("No finding") or a 404, never a finding. An ask or a review whose trace changed while it ran (a label, an event, the expected length or the file) says so in its warnings; the answer stays the one for the trace as it was when asked. The tool trace of an ask names the expected length a find_fault or describe_event call was computed at when it is not the one the model sent (`expected_length_used_m`). Audit records of an ask and a review name the file their answer rests on.
- `/v1/ask` resolves its expected length once and answers at it: before, an ask with no length (or with null) could name `expected_length_m: null` while its answer said "short of the expected length (8,000.0 m)", because a `PUT /v1/traces/:id/expected-length` that landed while the ask ran was read again by the deterministic reference (and by the model's tool calls). The ask, and the AI second opinion, now rest on the one entry their route read after their own length change: every find_fault and describe_event inside them, the model's included, uses that entry and its length (none when it has none), the model cannot choose another one, and the reply names it. A disagreement can no longer come from the length changing mid-ask.
- The page never shows another trace's length in the open trace's box: a trace opened while its length is on its way shows that length (before, it showed what the box held for the trace open before it, and the next grade stored that). A trace whose write failed shows the edit again, and it is sent at the next action.
- A page in a second tab shows a length set in the first: a box the person has not edited sends no length, and the page takes the length each reply used (grade, ask, cable summary, the trace read, the PDF and CSV), shows it, and grades or finds the fault again when what is on screen was made at another length. The PDF and CSV are saved at the server's length too, not the one the box last showed. Before, such a tab kept saying Pass, saved a CSV failing at the other tab's length, and could not clear it. An emptied box still sends null.
- A fiber whose checks fail stays FAIL when the trace cannot show it reaching its expected length: the cable batch no longer marks it not graded. The grade, the fiber PDF (verdict and notes), the fiber CSV (a not graded `far end not confirmed` check on the end row) and the cable PDF and CSV say the far end is not confirmed beside the FAIL.
- The page puts the kept expected length back in its box after a reload, sends `null` when a kept length is emptied, and drops a grade or an answer whose length is no longer the one on screen (it grades again), so it never shows a result for other inputs.
- The length box always shows the length the server keeps for the open trace, whichever way the trace opened (upload, a re-upload of the same file, the list, a reload, the cable table), and any change of the box, an emptied box included (sent as `null`), reaches the server before the page grades, summarizes the cable or saves a PDF or CSV: with no grade on screen it is sent with a deterministic ask, which records no grade. Before, an emptied box with no grade on screen sent nothing, so the files and the cable row still said FAIL at the old length. The upload reply now carries `expected_length_m` (optional, as on the trace), and a unit switch no longer changes the length by rounding.

## [2.3.2] - 2026-10-31

### Added

- `AUTH_MODE=lan`: no key and no sign-in, for a server on a trusted private network such as a home network. It answers only private peer addresses (a public address gets `403 not_lan`), only the names in the new `LAN_HOSTS` setting or `localhost` in the `Host` header (anything else gets `421 host_not_allowed`, naming the addresses to use, which also blocks DNS rebinding), and no cross-site writes. Rate limits count per device address. The page says "Home network" and the Legal dialog says who can get in. See [docs/auth.md](docs/auth.md).
- `LAN_HOSTS`: plain host names or IPv4 addresses, checked one label at a time. With `lan`, the service refuses `TRUST_PROXY=true` and any `CORS_ORIGINS` outside `localhost` and `LAN_HOSTS`.

## [2.3.1] - 2026-10-31

### Added

- A Legal and Security dialog in the page, opened from the footer or `/#legal` and `/#security`: terms, privacy notice, security summary, open-source credits and copyright. Its privacy text is filled from the running settings (how long traces are kept, whether they go to disk, which AI service gets data, who can get in). `LICENSE` and `THIRD-PARTY-NOTICES.txt` ship in the repository and in the image.
- `/.well-known/security.txt` (RFC 9116), public without sign-in, and the `PUBLIC_URL` setting for its `Canonical` line.
- The AI second opinion: an advisory read of two code-drawn pictures of the trace by a Claude model, off by default (`REVIEW_ENABLED`), Anthropic only. It never changes the fault, the verdict or the next steps. `POST /v1/traces/:id/review`, a page section, `bsx review`, and the settings `ANTHROPIC_REVIEW_MODEL` (default `claude-opus-5-5`), `REVIEW_EFFORT` and `REVIEW_DEADLINE_MS`.
- Trace pictures drawn by code, with no model call: `GET /v1/traces/:id/plot.png`, `bsx plot` and the MCP tool `trace_plot`.
- Feet or meters for everything the server writes in words: the answer, next steps, grading text, CSV headers, PDF reports and CLI output. `DEFAULT_UNITS` (feet by default) and `units=ft|m` on any request. JSON numbers stay in meters.
- Parallel upload of many files on the page, with retries, a cancel button and the per-key limit of 200 traces. `GET /v1/traces` lists the caller's own traces so the page can rebuild its list after a reload.
- `deterministic_only` on `POST /v1/ask`: the code's answer alone, with no model call, to re-read it in another unit.
- `offset_m` in `GET /v1/traces/:id/samples`, saying where sample 0 sits on the display scale.
- Reports and exports (PDF, CSV) take `expected_length_m`, so they carry the same finding and grade as the answer.
- `Retry-After` on every `429` and `503`, honored by the page.

### Changed

- **Upgrade note:** `TRACE_MAX_PER_KEY` now defaults to 200 (it was 50).
- **Upgrade note:** `RATE_LIMIT_BURST` must be at least 6, the cost of the dearest request. The service refuses to start below it.
- **Upgrade note:** the Docker image now runs as user `bsapi`, uid and gid 10001 (it was uid 1000). A `PERSIST_DIR` volume written by an older image must be made owned by 10001. The runtime image no longer contains `npm`, `npx`, `corepack` or `yarn`, and the EKS manifests are hardened.
- Every distance in the answer text is measured past the launch cable, and says which basis it uses. With no launch cable there is one plain distance.
- A healthy fiber gets "No break found", never an invented break. A break is claimed only when the light ends short of an expected length you gave, and a marginal event is not called a break.
- When the AI cross-check fails, the verdict and next steps are never taken from the model.
- The page names the distance basis wherever it shows a distance, fingerprints its brand and font URLs, and keeps one source of truth for the fault.

### Fixed

- Listing persisted traces no longer analyzes them: it reads only their stored metadata, and the number of files read is bounded.
- Exports no longer fail on a trace with no end event. Positions in the second opinion are labeled past the launch cable.
- The second opinion handles an empty first answer from the model, and rendered trace pictures are cached and encoded more cheaply.
- The gainer check now also runs on events described by `describe_event`.
- The audit record for a second opinion keeps its count, kinds and status. Deterministic asks are audited.
- Several quality fixes from static analysis (linear-time regular expressions, small code smells).

## [2.3.0] - 2026-10-31

The first tagged release. `package.json` said `0.1.0` until this version, so the history before it has no version numbers. What follows is what a 2.3.0 install contains that earlier snapshots did not.

### Added

- Fault answers along the fiber: which event, the distance on the instrument's display, the distance past the launch cable, the plus or minus, the loss and reflectance, the pass or fail verdict and next steps.
- A possible-gainer flag on one-way shots: low confidence, the gainer named, and the next step to shoot from the other end and use the two-way average.
- Claude Sonnet 5.5 (`claude-sonnet-5-5`) as the default model on the Anthropic API.
- An enterprise redesign of the page: a result bar, a trace list, tabs, unit and theme switches, brand assets, favicons and self-hosted fonts.
- The OTDR workbench: event labels and hand-added events ([docs/labels.md](docs/labels.md)), cursor measurements ([docs/measurements.md](docs/measurements.md)), span and pass / fail against cited limit profiles with shot-quality checks ([docs/pass-fail.md](docs/pass-fail.md)), bidirectional, two-wavelength and baseline comparison and the whole-cable batch ([docs/multi-trace.md](docs/multi-trace.md)), multimode 850 / 1300 nm ([docs/multimode.md](docs/multimode.md)), and PDF, CSV and `.sor` exports ([docs/reports.md](docs/reports.md)), with the REST routes, MCP tools and page to match.
- Sign-in through Entra ID or Google behind a gate (`AUTH_MODE=proxy`: AWS load balancer, Cloudflare Access, Google IAP, oauth2-proxy), and `AUTH_MODE=local` for Docker on your own computer ([docs/auth.md](docs/auth.md)). An EKS deployment behind an Application Load Balancer ([docs/eks.md](docs/eks.md)).

### Changed

- When the model's pick agrees with the code, the answer, verdict, next steps and warnings are the code's own, and the model can only lower the confidence.
- The evaluation scores the distance along the fiber (display distance and distance past the launch cable).
