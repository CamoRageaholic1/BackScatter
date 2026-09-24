# VETRO FiberMap Integrations API: notes for the adapter

Read from the tenant's Developer Portal (Guides and API Reference, Integrations API v3.1.0, OAS 3.0.1, served by Scalar at `app.vetro.io/fibermap/docs`) on 2026-09-24: the API spec and the Guides text first, then the full API Reference text the repo owner exported from the site, including the schema (models) section with its dropdowns opened, which this version was checked against. This is a summary of what the adapter uses, not a copy of the spec. Re-check the portal when VETRO changes the API.

## Access

- Server (US): `https://api.vetro.io`. Other regions have their own portals (`fibermap.uk.vetro.io/docs`, `fibermap.za.vetro.io/docs`); their API hosts are not in this spec, so `VETRO_BASE_URL` must be set explicitly for them.
- Auth: header `token: <token>` (scheme `ApiKeyAuth`). A `token` query parameter exists but is scoped to the OGC endpoints only; the adapter never puts the token in a URL.
- Tokens: Personal tokens act as the user who created them (their permissions, attributed to them, stop working if the account is deactivated). Pre-Built Integration Tokens need an automation package; the customer curates their plans and layers. VETRO asks for one clearly labelled token per workflow.
- Each operation names the permission it needs (for example "Query Features", "Retrieve Layers And Metadata", "Retrieve Circuit Details"); a token without it gets 403.
- Terms of use that bind this code: no sharing tokens, call only APIs listed in the Developer Portal, respect usage limits, no reverse engineering. The adapter therefore calls only the documented read endpoints below and never a write endpoint.

## Rate limits (per operation, from the API Reference)

| operations | personal token | integration token |
|---|---|---|
| layers, plans, plan details / phases / tags, settings, lifecycle, features/query, material and labor templates, network/circuit_details, circuit_data, terminals, provisioning, users | 10 / 10 s | 200 / 10 s |
| export/layer, export/plan | 1 / 1 hour | 1 / 10 s |
| address_genius/search/published | 200 / 1 s | 200 / 1 s |

A 429 carries `Retry-After`. The adapter keeps one client-side budget per token class for all its calls (at most 10 or 200 in any 10 s, which is within every per-operation limit it uses) and honours `Retry-After`.

## Errors

401, 403, 404 and 429 bodies are `{ "error": "<text>" }`; 400 (and 415 on the network endpoints, for a wrong content type) are `{ "errors": { ... }, "message": "<text>" }`. The adapter reports the status and a short, token-redacted snippet of the body.

## Endpoints the adapter uses (all read)

| call | use |
|---|---|
| `GET /v3/settings` | `{ preferred_currency, preferred_unit }`; also the token check |
| `GET /v3/layers` | `{ layers: [{ id, category_id, label, mappable, feature_type, geom_type, available_attributes: { <name>: { id, default_value, display_order, html_element, html_input_type, is_required, maximum, minimum, source_layer_id, permitted_values, ... } }, description, style }], categories }`. There is no data type field on an attribute: the adapter reads numeric vs text from `html_input_type` (`number`), `html_element` (`textarea`, `select`), `minimum` / `maximum` and `permitted_values`. |
| `GET /v3/plans` | `{ projects: [{ id, label }], plans: [{ id, label, project_id, phase_id, tags }] }` |
| `GET /v3/features/query` | the data. Query params: `offset` (default 0), `limit` (1 to 50,000, default 100), `order`, `plan_ids`, `layer_ids`, `filter`, `included_vetro_ids`, `include_association_presence`, `include_line_nesting`, `include_point_assignments`, `unit` (`metric` / `imperial`). Arrays are comma separated; the reference example percent-encodes the commas (`plan_ids=1%2C2`) and so does the adapter. Returns a JSON **array** of features `{ type, geometry (or null), properties (org-defined attributes, e.g. `ID`), x-vetro: { layer_id, vetro_id, plan_id, feature_type, parent_vetro_id, child_vetro_ids, start_point_vetro_id, end_point_vetro_id, parent_line_vetro_ids, child_line_vetro_ids, status_id, created_time, last_edited_time, has_associated_data_records, has_associated_features, material_template_id, labor_template_id } }`. |
| `GET /v3/features/templates/material/{ids}` | one or several (comma separated) material template ids; array of `{ id, label, description, manufacturer, part_number, layer_id, ... }` in id order; 404 if any id does not exist or is a hidden Planning Tool template. The adapter reads the cable's template (`x-vetro.material_template_id`) for its spec text and, when the attributes do not name it, the fiber type (G.652 / G.655 / G.657 in the text). |
| `POST /v3/network/circuit_details` | body `{ vetro_ids: [...] }`. Returns an **array, one entry per requested feature**: `[{ vetro_id, fiberpaths: [{ fiberpath_id, type, ID, attributes }] }]` |
| `POST /v3/network/circuit_data` | body `{ fiberpath_ids: [...] }` (1 to 1000 integers). Returns `[{ fiberpath_id, type, attributes, start_data, end_data }]`. Each end is `CircuitEndpointDataEquipment` `{ type: "equipment", vetro_id, ID, port_number, side (a / b), mappable_point_vetro_id, mappable_point_ID }` or `CircuitEndpointDataCable` `{ type: "cable", vetro_id, ID, fiber_number, side (start / end), mappable_point_vetro_id, mappable_point_ID }`. A stored fiberpath's `type` is `circuit`, `leased` or `reserved`. |
| `POST /v3/network/terminals` | body `{ vetro_ids: [...] }` (at least one). Returns a map from each source vetro_id to `[{ parent: { vetro_id, ID }, equipment: { vetro_id, ID, port_number, side } or null when the terminal is not on equipment }]`. On the allowlist; not used by the route build. |

Not used: every write endpoint (plans, projects, features, features/delete, files, templates build, changeset), exports (1 per hour on a personal token), Address Genius, users, lifecycle, plan details, and `GET /v3/network/provisioning/{vetro_id}` (a service location's drop and upstream connections; permission "Get Provisioning Data"; the locator does not need it). An earlier version of these notes said provisioning needs write access; the API Reference does not say that, so the claim is withdrawn.

## Data model facts the adapter relies on

- A layer's `feature_type` is a **nullable** enum ("the categorization of a Feature within the VETRO platform"); the exported models section lists `null`, `network_point`, `chief_office`, `junction`, `service_location` before a "Show all values" button, so the rest of the enum is not in that export. The adapter also looks for `fiber_cable`, `duct`, `pole`, `slack_loop`, `equipment_splice_closure` and `bridge_cable`, from the spec's feature type list. A layer with a null `feature_type` (a custom layer) is never matched by type. `bsx vetro layers` shows which layers each role found and lists untyped layers, and `VETRO_LAYERS` assigns layers by id when a tenant differs.
- A layer's `geom_type` is `Point`, `LineString`, `Polygon`, `MultiPolygon` or null, and `mappable` is false for layers not shown on the map ("Equipment, for example, is not mappable"). Feature geometry is GeoJSON in lng, lat order; lines are `LineString`.
- Equipment (splice closures, splitters) has `parent_vetro_id` set to the point it lives in and **null geometry**; its location is its parent's. A point's `child_vetro_ids` lists what it holds.
- `include_point_assignments=true` fills a network line's `start_point_vetro_id` / `end_point_vetro_id`.
- `include_line_nesting=true` fills `parent_line_vetro_ids` and `child_line_vetro_ids` "for duct/cable nesting relationships": for a cable, the ducts it is in.
- `unit=imperial` returns length attributes in feet.
- `x-vetro.material_template_id` is a nullable id, looked up with `GET /v3/features/templates/material/{ids}` (the models section says so); `labor_template_id` likewise with the labor endpoint (not used).
- Splice connections are modelled (the change set's connection changes join a cable interface in an enclosure, `enclosure_vetro_id`, to a fiber or port), but no read endpoint returns them: only the fiberpath reads above show where a traced path starts and ends. That is why the adapter cannot tell a spliced fiber from one expressing through a closure.
- Attribute names are org-defined; read them from `/v3/layers` `available_attributes` and configure the few the locator needs (slack length, jacket marks, fiber count) instead of guessing.
- `filter` takes a query string over "material", "layer", "plan" and feature attributes (reference example: `layer="Backbone" AND ID="BB-12345" AND plan="fiber-land" AND material~="Flex-Span"`). Not used yet: structures are read by plan and layer, since the filter is not spatial.

## Webhooks (from the Guides)

- VETRO's best practice is webhooks over polling. A webhook is registered with `POST /v3/webhooks` (or by hand in the portal's Webhooks tab) with `{url, label, rules:[{event_types:[...], filters:{plan_ids:[...]}}]}`. Feature events: `feature.created`, `feature.updated`, `feature.deleted`; change sets: `changeSet.created`, `changeSet.updated`.
- VETRO POSTs an **array** of events `{meta:{eventType}, data:{vetro_id, ...}}`. Payloads are minimal on purpose: fetch the current feature with `GET /v3/features/query?included_vetro_ids=<id>&limit=1`. Return 2xx within a few seconds; VETRO retries non-2xx with exponential backoff.
- The Guides do not describe a signature on webhook deliveries, so the receiver must be protected on our side (secret in the path, HTTPS only).
- Registering the webhook is a write. This service never registers it: the owner creates it in the Webhooks tab and points it at the receiver.

## Other notes from the Guides

- Write-back exists (change sets, `apply=true` needs the APPLY CHANGESET permission) but is out of scope: this service is read-only against VETRO.
- The lifecycle sample reads `features_statuses` while the API Reference returns `feature_statuses`. Not used here; noted in case a future write-back needs it.
