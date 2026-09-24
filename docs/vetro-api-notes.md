# VETRO FiberMap Integrations API: notes for the adapter

Read from the tenant's Developer Portal (Guides and API Reference, Integrations API v3, served by Scalar at `app.vetro.io/fibermap/docs`) on 2026-09-24, from the repo owner's session and the Guides text he exported. This is a summary of what the adapter uses, not a copy of the spec. Re-check the portal when VETRO changes the API.

## Access

- Server (US): `https://api.vetro.io`. Other regions have their own portals (`fibermap.uk.vetro.io/docs`, `fibermap.za.vetro.io/docs`); their API hosts are not in this spec, so `VETRO_BASE_URL` must be set explicitly for them.
- Auth: header `token: <token>` (scheme `ApiKeyAuth`). A `token` query parameter exists but is scoped to the OGC endpoints only; the adapter never puts the token in a URL.
- Tokens: Personal tokens act as the user who created them (their permissions, attributed to them, stop working if the account is deactivated). Pre-Built Integration Tokens need an automation package; the customer curates their plans and layers. VETRO asks for one clearly labelled token per workflow.
- Terms of use that bind this code: no sharing tokens, call only APIs listed in the Developer Portal, respect usage limits, no reverse engineering. The adapter therefore calls only the documented read endpoints below and never a write endpoint.

## Rate limits (`GET /v3/rate_limit_doc`)

| class | personal token | integration token |
|---|---|---|
| read_medium (layers, plans, settings, features/query, lifecycle, export status) | 10 / 10 s | 200 / 10 s |
| medium (network/circuit_details, circuit_data, terminals) | 10 / 10 s | 200 / 10 s |
| read_low (export/plan, export/layer) | 1 / 1 hour | 1 / 10 s |

A 429 carries `Retry-After`. The adapter budgets requests client side per token class and honours `Retry-After`.

## Endpoints the adapter uses (all read)

| call | use |
|---|---|
| `GET /v3/settings` | `preferred_unit`, `preferred_currency`; also the token check |
| `GET /v3/layers` | `{layers:[{id, label, feature_type, geom_type, available_attributes{name:{...}}}], categories}`: find the cable, pole, slack loop, network point, closure and duct layers and their attribute names |
| `GET /v3/plans` | `{projects:[{id,label}], plans:[{id,label,project_id,phase_id,tags}]}` |
| `GET /v3/features/query` | the data. Query params (form style, comma separated arrays): `plan_ids`, `layer_ids`, `included_vetro_ids`, `filter` (query filter), `offset`, `limit` (1 to 50,000, default 100), `order`, `unit` (`metric`/`imperial`), `include_point_assignments`, `include_line_nesting`, `include_association_presence`. Returns a JSON **array** of GeoJSON-like features: `{type, geometry (Point / LineString / Polygon / MultiPolygon / null, lon-lat), properties (org-defined attributes, e.g. `ID`), x-vetro {layer_id, vetro_id (uuid), plan_id, feature_type, parent_vetro_id, child_vetro_ids, start_point_vetro_id, end_point_vetro_id, parent_line_vetro_ids, child_line_vetro_ids, status_id, ...}}` |
| `POST /v3/network/circuit_details` | body `{vetro_ids:[...]}`: fiberpaths (circuits) through the given features |
| `POST /v3/network/circuit_data` | body `{fiberpath_ids:[...]}`: each fiberpath's start/end terminals (`cable` with `fiber_number`, or `equipment` with `port_number`, `side`) |
| `POST /v3/network/terminals` | body `{vetro_ids:[...]}`: terminal equipment and ports along traced fiberpaths |

Not used: every write endpoint (plans, projects, features, changeset, files, templates build), exports (read_low: 1 per hour on a personal token), and `GET /v3/network/provisioning/{vetro_id}`, which requires write API access.

## Data model facts the adapter relies on

- Feature types include `fiber_cable`, `duct`, `pole`, `slack_loop`, `network_point`, `junction`, `chief_office`, `service_location`, `equipment_splice_closure` (and other equipment), `bridge_cable`, `path`.
- Equipment (splice closures, splitters) has `parent_vetro_id` set to the point it lives in and **null geometry**; its location is its parent's.
- `include_point_assignments=true` fills a line's `start_point_vetro_id` / `end_point_vetro_id`.
- `include_line_nesting=true` fills `parent_line_vetro_ids` (for a cable: the ducts it is in) and `child_line_vetro_ids`.
- `unit=imperial` returns length attributes in feet.
- Attribute names are org-defined; read them from `/v3/layers` `available_attributes` and configure the few the locator needs (slack length, jacket marks, fiber count) instead of guessing.

## Webhooks (from the Guides)

- VETRO's best practice is webhooks over polling. A webhook is registered with `POST /v3/webhooks` (or by hand in the portal's Webhooks tab) with `{url, label, rules:[{event_types:[...], filters:{plan_ids:[...]}}]}`. Feature events: `feature.created`, `feature.updated`, `feature.deleted`; change sets: `changeSet.created`, `changeSet.updated`.
- VETRO POSTs an **array** of events `{meta:{eventType}, data:{vetro_id, ...}}`. Payloads are minimal on purpose: fetch the current feature with `GET /v3/features/query?included_vetro_ids=<id>&limit=1`. Return 2xx within a few seconds; VETRO retries non-2xx with exponential backoff.
- The Guides do not describe a signature on webhook deliveries, so the receiver must be protected on our side (secret in the path, HTTPS only).
- Registering the webhook is a write. This service never registers it: the owner creates it in the Webhooks tab and points it at the receiver.

## Other notes from the Guides

- Write-back exists (change sets, `apply=true` needs the APPLY CHANGESET permission) but is out of scope: this service is read-only against VETRO.
- The lifecycle sample reads `features_statuses` while the API Reference schema says `feature_statuses`. Not used here; noted in case a future write-back needs it.
- Error bodies: numeric HTTP status plus JSON with a message and, where relevant, details. Check the status before the body.
