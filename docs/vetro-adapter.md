# VETRO adapters

Three ways in, all read-only against VETRO, all producing the same validated PlantRoute:

1. **VETRO v3, live** (`src/plant/providers/vetro-v3.ts`). Built from the tenant's Developer Portal
   (FiberMap Integrations API v3), summarized in [`vetro-api-notes.md`](vetro-api-notes.md). Set a token
   and it is ready. This is the one to use.
2. **Declarative mapping adapter** (`src/plant/providers/vetro.ts`), for a different tenant, region or
   API: it ships with no endpoints or field names and is driven by a mapping file. It is used only when
   `VETRO_MAPPING` is set. See "Declarative mapping adapter" below.
3. **GeoJSON exports** through the file provider, no token. See the last section.

The registry picks (1) when `VETRO_TOKEN` or `VETRO_TOKEN_FILE` is set and `VETRO_MAPPING` is not.

## VETRO v3 (live)

### Set it up

1. In VETRO, create a token for this service and label it for this one workflow (the Guides ask for one
   token per workflow). A **Personal token** acts as you, with your permissions, and gets 10 reads per
   10 s. A **Pre-Built Integration token** gets 200 per 10 s. Either works; set `VETRO_TOKEN_CLASS` to
   match so the client paces itself under the limit.
2. Put the token in a file readable only by the service (`VETRO_TOKEN_FILE=/run/secrets/vetro`), or in
   `VETRO_TOKEN`. It is sent only in the `token` header, never in a URL, never logged, and redacted from
   every error (plain and URL-encoded), including server bodies that echo it.
3. Check it and look at what your tenant really has:

   ```sh
   npx tsx src/cli.ts vetro status            # GET /v3/settings: token OK, preferred unit, budget
   npx tsx src/cli.ts vetro layers            # layers, feature types, attributes, and which attribute is used for what
   npx tsx src/cli.ts vetro cables F12        # cables matching F12, with their end points and length
   npx tsx src/cli.ts vetro route F12         # the route: structure table, attributes used, every default and warning
   npx tsx src/cli.ts vetro route F12 --rev   # the same cable built from its B end
   npx tsx src/cli.ts vetro paths F12         # fiberpaths through the cable, as VETRO returns them
   ```

4. Read the "Values not from VETRO" and "Warnings" lists that `vetro route` prints. Confirm or correct
   the attribute picks with `VETRO_ATTRS`, and supply what VETRO does not store (helix factor, group
   index, IFC, risers, closure coil) with `VETRO_DEFAULTS` and `VETRO_ROUTE_OVERRIDES`, until the only
   warnings left are ones you accept. Every locate on that route carries one line saying how many
   warnings its as-built has, so a tech sees when a distance rests on defaults.

| env | what |
|---|---|
| `VETRO_TOKEN` / `VETRO_TOKEN_FILE` | The API token (the file is preferred: a mounted secret). |
| `VETRO_TOKEN_CLASS` | `personal` (default, 10 per 10 s) or `integration` (200 per 10 s). |
| `VETRO_BASE_URL` | Default `https://api.vetro.io` (the documented US server). Other regions: set their API host. Must be https (http only for localhost, or with `VETRO_ALLOW_HTTP=true` for a lab proxy). |
| `VETRO_SNAP_FT` | A structure within this distance of the cable line is on the cable (default 25). |
| `VETRO_ATTRS` | JSON: which attribute holds what, when the auto-pick is ambiguous or wrong. |
| `VETRO_DEFAULTS` | JSON: values VETRO does not store, for every cable. |
| `VETRO_ROUTE_OVERRIDES` | Path to a JSON file of per-cable (and per-structure) values, keyed by the cable's `ID` property or its vetro_id. |
| `VETRO_PLAN_IDS` | Extra plan ids to look in for structures, besides the cable's own plan (comma separated). |
| `VETRO_LAYERS` | JSON: which layers play a role, by layer id, when `feature_type` does not find them (e.g. `{"closure":[105],"slack":[103]}`). Roles: `cable`, `duct`, `pole`, `slack`, `point`, `junction`, `co`, `closure`. |
| `VETRO_PAGE_LIMIT`, `VETRO_MAX_PAGES`, `VETRO_TIMEOUT_MS`, `VETRO_MAX_RESPONSE_MB` | Paging (default 5000 per page, 100 pages), request timeout (60 s), response size limit (64 MB). |
| `VETRO_WEBHOOK_SECRET` | Turns on the webhook receiver (below). At least 32 URL-safe characters. |
| `VETRO_WEBHOOK_SECRET_FILE` | A file holding the webhook secret (a mounted secret), read at startup when `VETRO_WEBHOOK_SECRET` is empty; the variable wins when both are set. An empty or unreadable file stops startup without echoing the secret or the path. The same length and URL-safe rules apply. |

### What it calls

Only these, all reads. Anything else is refused in code before a request is built
(`V3_ALLOWED`, `assertAllowed`), and the tests check that nothing else ever reaches the server:

| call | used for |
|---|---|
| `GET /v3/settings` | the token check (`bsx vetro status`) |
| `GET /v3/layers` | finding the cable, pole, network point, junction, chief office, slack loop, splice closure and duct layers by `feature_type`, and their attribute names |
| `GET /v3/plans` | listing plans |
| `GET /v3/features/query` | all plant data: `plan_ids`, `layer_ids`, `included_vetro_ids` (comma separated, encoded `%2C` as in the reference example), `offset` / `limit` paging, always `unit=imperial`, `include_point_assignments`, `include_line_nesting` |
| `GET /v3/features/templates/material/{ids}` | the cable's material template (`x-vetro.material_template_id`): manufacturer, part number and label for the cable spec. Only digit ids reach the path. |
| `POST /v3/network/circuit_details`, `POST /v3/network/circuit_data`, `POST /v3/network/terminals` | the fiberpath helper (`bsx vetro paths`); `circuit_data` in batches of at most 1000 ids |

Never called: any write endpoint (features, plans, change sets, files), exports (1 per hour on a personal
token), `network/provisioning` (it needs write access), and `POST /v3/webhooks` (registering a webhook
is a write; you create it in the portal).

### How a route is built

For `vetro:<cable vetro_id>`:

1. **The cable.** `features/query?included_vetro_ids=<id>&include_point_assignments=true&include_line_nesting=true`.
   Its LineString (or MultiLineString) is oriented from `start_point_vetro_id`: A is the cable's start
   point, whichever way the line was digitized. No point assignment: the line's own direction, warned.
2. **Structures.** Every pole, network point, junction and chief office in the cable's plan (and
   `VETRO_PLAN_IDS`) is projected onto the line; those within `VETRO_SNAP_FT` are on the cable, in
   order of distance along it. The cable's end points are kept up to 4 x the snap (at least 100 ft).
   Spans are the geodesic distance along the line between consecutive structures. The count of
   structures left off (further than the snap) is listed.
3. **Kinds.** Pole layer: `pole`. Chief office: `hut`. Network point: from the `pointType` attribute
   (handhole, manhole, vault, cabinet or FDH, pedestal, building), else from its `ID`, else `other`
   (warned).
4. **Aerial or UG.** A span is underground where a duct the cable is nested in
   (`parent_line_vetro_ids`) covers it; else the cable's `placement` attribute decides; else aerial,
   warned. Per structure `spanType` overrides win.
5. **Slack loops.** A loop whose `parent_vetro_id` is a structure on the cable goes there. A loop whose
   parent is this cable, or that has no parent, goes to the nearest structure within the snap. A loop
   whose parent is some other feature (another cable at a shared pole) is left off and counted in a
   warning. Length from the `slackLength` attribute (feet: `unit=imperial`). A structure read by two
   cables of a path is counted once.
6. **Splice closures.** `equipment_splice_closure` features (no geometry) whose `parent_vetro_id` is a
   structure on the cable. Stored coil from the `closureCoil` attribute, else the structure override,
   else `VETRO_DEFAULTS.spliceCoilFtTotal` (a total at the closure, split evenly each side). These read
   endpoints do not say whether this fiber is spliced at a closure or passes through it; each closure
   on the cable is treated as a splice point with its coil, and a warning says so. A jump in the jacket
   marks across a closure larger than the stored sheath marks a new reel (warned).
7. **Risers.** At a pole where the span type changes (aerial to UG): the per-pole override, else
   `VETRO_DEFAULTS.riserFt`, else 0 (warned).
8. **Jacket marks.** From the `markIn` / `markOut` attributes on structures; swapped for `:rev`.
9. **Cable spec.** Fiber count from `fiberCount`. The spec text is the `cableType` attribute plus the
   cable's material template (manufacturer, part number, label). Fiber type is parsed from the attribute
   when it names an ITU type (`G.652.D`, `G.657.A1`, `G.655`), else from the material template, else the
   override or default. A template VETRO answers 404 for (hidden or removed) is skipped. Helix factor, helix
   tolerance, sag, group index, IFC and entrance coil at each end: the per-cable override, else
   `VETRO_DEFAULTS`, else a built-in value; every default use is a warning with advice.
10. The result is validated like every other route. `route.meta.vetro` lists the cable(s), the
    attribute picks and how each was made, and every assumption with its source; `meta.importWarnings`
    has the warnings. `GET /v1/routes/<id>` returns both.

Route ids: `vetro:<vetro_id>` (A = the cable's start point), `vetro:<vetro_id>:rev` (from the B end),
and `vetro:path:<id1>,<id2>,...` for a strand that runs through several cables: they are joined where
one ends and the next starts (either orientation), with one cable section each (its own spec, helix and
group index), and a warning when VETRO has no closure at the join. `findRoutes` matches the `.sor`
cable ID, fiber and A / B location text against each cable's `ID`, label and end-point names, and
suggests `:rev` when the file's locations are reversed.

### Attribute picks

Attribute names are defined by each organization. `bsx vetro layers` shows the picks. The rule for each
is stated, and a pick is made only when exactly one attribute matches; otherwise it is reported as
ambiguous or not found and `VETRO_ATTRS` decides. VETRO's attribute metadata has no data type, so
"numeric" means an HTML `number` input or a minimum / maximum, and "text" means a text-like input, a
textarea, a select or a list of permitted values; an attribute with none of those is judged by its name
alone:

| key | on | picked when exactly one attribute is |
|---|---|---|
| `slackLength` | slack loops | numeric, named like slack / length / coil / loop |
| `markIn`, `markOut` | poles, points, junctions, chief offices | numeric, named like footage / mark / seq with in / start (out / end) |
| `fiberCount` | cables | numeric, named like fiber count / strands |
| `cableType` | cables | text, named like cable type / spec / model |
| `placement` | cables | text, named like placement / installation type |
| `pointType` | network points | text, named like type / kind / category |
| `closureCoil` | splice closures | numeric, named like coil / slack / storage |
| `label` | cables and structures | named exactly `name` or `label` |

```sh
VETRO_ATTRS='{"slackLength":"Slack Length","markIn":"Footage In","markOut":"Footage Out","pointType":"Structure Type"}'
```

### Values VETRO does not store

```sh
VETRO_DEFAULTS='{"helixFactorPct":1.5,"helixTolPct":0.3,"sagPct":0.2,"fiberType":"G652D",
  "groupIndex":{"1310":1.4676,"1550":1.4682,"1625":1.4686},"ifcFt":120,"entranceCoilFt":50,
  "riserFt":30,"spliceCoilFtTotal":120,"slackFt":0,"markTolPct":1}'
```

`VETRO_ROUTE_OVERRIDES` (a file) takes the same keys per cable, plus `bIfcFt`, `bEntranceCoilFt` and
per-structure facts (keyed by the structure's `ID`): `riserFt`, `slackFt`, `spliceCoilFtTotal`, `kind`,
`spanType`, `mark`, `markOut`, `patch`, and at a splice closure `reelAfter`, `fiberTypeAfter` and
`groupIndexAfter` (a fiber-type change, in the A to B sense; not applied to a `:rev` route):

```json
{
  "F12": {
    "helixFactorPct": 1.4,
    "structures": {
      "P-26": { "riserFt": 35 },
      "P-34": { "spliceCoilFtTotal": 120, "reelAfter": "R-2" },
      "FDH-KB": { "patch": true }
    }
  }
}
```

Overrides are recorded as assumptions but not warned: they are your as-built facts.

### Rate limits, retries and caching

- Client-side budget per token class (a sliding window: 10 or 200 requests in any 10 s), before every
  attempt, retries included. The budget is per process: several processes on one token share VETRO's
  limit, so give each its own token.
- 429 and 5xx retry up to 3 times with backoff and jitter, honouring `Retry-After` (seconds or an
  HTTP date). A `Retry-After` longer than 60 s stops with a clear error instead of retrying early.
- Redirects are not followed; responses are size-limited while streaming.
- Layers and plans are cached for an hour, feature pages for 10 minutes. The webhook drops the
  feature cache as soon as VETRO says something changed.

### Webhook (optional)

VETRO recommends webhooks over polling. To keep routes current without waiting for the cache:

1. Set `VETRO_WEBHOOK_SECRET` (for example `openssl rand -hex 24`) and serve the API over HTTPS.
2. In the VETRO portal's Webhooks tab, create a webhook to
   `https://<your host>/v1/vetro/webhook/<VETRO_WEBHOOK_SECRET>` for `feature.created`,
   `feature.updated`, `feature.deleted`, `changeSet.created` and `changeSet.updated`, filtered to the
   plans you locate on.

The receiver takes no API key (VETRO cannot send one) and the Guides describe no signature, so the path
secret is the credential: compared in constant time, never logged (logs show
`/v1/vetro/webhook/[redacted]`), never echoed. A wrong secret gets the same 404 as any unknown path, and
repeated guesses are throttled. A delivery is an array of events; the receiver answers at once, fetches
nothing, drops the cached feature pages when a feature or change set event arrives, and writes an audit
record with the event counts. The next route build reads the current features from VETRO.

### Known gaps

- Whether a fiber is spliced or expresses through a closure is not read (see step 6). A closure with no
  splice on your strand still counts as a splice point with its coil.
- `parent_vetro_id` is documented for equipment; the slack loop rule in step 5 is conservative.
- Structures come from the cable's whole plan (the `filter` query syntax is not in the notes), so a
  large plan costs more pages on the first build.
- The fiberpath helper prints what VETRO returns (each fiberpath's ID and its two ends: equipment, port
  and side, or cable and fiber, with the point they sit in); it does not infer splice connectivity or
  build a strand route by itself. List the cables in order as `vetro:path:...`.
- The layer roles rely on `feature_type`. The exported models section confirms `network_point`,
  `chief_office`, `junction` and `service_location` (and that the field can be null); `fiber_cable`,
  `pole`, `slack_loop`, `equipment_splice_closure` and `duct` come from the spec's full list, behind
  the export's "Show all values" button. Check `bsx vetro layers` first: a role with no layer is
  reported there and in every route's warnings, untyped custom layers are listed, and `VETRO_LAYERS`
  assigns layers by id.
- No live run against the tenant from the build sandbox (no network path). Run the checklist below.

### Checklist against the real tenant (read-only, before relying on it)

1. `bsx vetro status` with a wrong token: HTTP 401, no token in the output.
2. `bsx vetro layers`: every role the adapter needs has a layer (else set `VETRO_LAYERS`), and every
   attribute pick is right (else set `VETRO_ATTRS`).
3. `bsx vetro route <cable>` on three known cables (one aerial, one with UG, one with a mid-span
   closure): structure order and count match the map and the as-built print; total length within 1% of
   VETRO's; three spot-checked spans within 2 ft; slack loops on the right poles with the right length;
   closures on the right structures; a pole's lat/lon matches the map.
4. Upload a real `.sor` of one of those cables (outside this repo): a splice case visible on the trace
   lands at its closure, and the answer names the right cable.
5. Burst `bsx vetro cables` with a personal token: no 429, or a 429 that is waited out.

## Declarative mapping adapter

Status: **gated**, and not needed for the VETRO v3 tenant above. `src/plant/providers/vetro.ts` ships
with **no endpoints, field names, auth scheme or splice semantics**. It is a declarative HTTP adapter:
everything tenant-specific lives in a JSON mapping file written from that tenant's API docs. Until the
base URL, the token and a mapping that validates are all present, it reports `ready=false` and its
`status` says exactly what is missing. The `<from tenant docs>` values below are the holes the docs
fill; the sections from here on describe this adapter only.

### Configuration

| env | what |
|---|---|
| `VETRO_BASE_URL` | Tenant API base, e.g. `https://<from tenant docs>`. Must be https (http only for localhost, or with `VETRO_ALLOW_HTTP=true` for a lab proxy). Every request path is relative to it. |
| `VETRO_TOKEN` or `VETRO_TOKEN_FILE` | The API token, or a file holding it (preferred: a mounted secret). Never logged; redacted from every error. |
| `VETRO_MAPPING` | Path to the mapping JSON (schema below). |
| `PLANT_PROVIDERS` | Include `vetro` (default `backscatter,file,vetro`). |

Route ids from this provider are `vetro:<id from the tenant>`.

### What to pull from the tenant API docs

Please send (or point me at) the sections that answer each of these. Where VETRO does not store a value,
say so; the mapping then takes it from `defaults` (the cable data sheet) instead.

1. **Auth.** How a token is issued; header name and format (or query parameter); read-only scope;
   expiry and rotation; whether one token covers all projects in the tenant.
2. **Base URL and versioning.** The tenant base URL, the API version in the path, deprecation policy.
3. **Cable features.** How to list cables and search them (by name, id, project); per cable: id, name,
   fiber count, fiber type or cable spec reference, and **geometry** (LineString / MultiLineString
   coordinates, and the **coordinate reference system**: the adapter needs WGS84 lon/lat), length
   attributes (recorded vs calculated, **units**).
4. **Structure / pole features.** Poles, handholes, manholes, vaults, cabinets, huts/COs: how to get
   the structures a given cable passes through (a relation, a query by cable, or only spatial); per
   structure: id, type codes (so we can map them to pole / handhole / manhole / vault / cabinet /
   pedestal / building / hut), label, point geometry, riser or dip length if stored.
5. **Span data.** Whether span length is stored (on the structure, on a cable segment, or only as
   geometry), which way it points (from the previous structure or to the next), units; aerial vs
   underground placement of each span and where that attribute lives (often the cable segment or
   conduit, not the pole).
6. **Slack loop features and lengths.** Feature type, the length attribute and its units, how a loop
   is tied to a structure (a structure reference, or only its location).
7. **Splice closures and their locations.** Feature type, id, location, the structure it hangs on,
   storage coil lengths if recorded, and **what the coil number means**: the total stored at the
   closure (map it to `coilFtTotal`) or the coil on each side of the case (`coilFtEachSide`); the
   adapter refuses to guess. Also whether a closure marks a **reel change**, a **fiber type change**
   (relocations with G.657.A1 in a G.652.D cable) or a **change of cable** (see "Multi-cable strand
   paths" below). We will not guess splice semantics: if the docs do not say, the mapping leaves those
   fields out.
8. **Sequential footage / jacket marks.** If VETRO stores them: which attribute on which feature
   (structure, cable segment ends, closures), in/out semantics at a slack loop or closure, reel ids,
   ascending or descending reels.
9. **Fiber type and cable spec.** Fiber type per cable or per segment; group index (IOR) at 1310 /
   1550 / 1625 nm and helix factor (EFL) if stored. Usually they are not: then we take them from the
   manufacturer data sheet into `defaults`.
10. **Ordering structures along a cable.** An explicit sequence attribute, a topology order (segment
    from / to), or nothing (then the adapter projects each structure onto the cable geometry and sorts
    by chainage; it refuses structures more than `maxOffsetFt` off the line).
11. **Cable segments.** If a route is several segments (reels) with closures between them: how to get
    them in order and each segment's fiber type.
12. **Inside plant.** IFC length FDP to entrance splice and entrance coil per hut, if stored anywhere
    (else `defaults.ifcFt` / `defaults.entranceCoilFt`).
13. **Pagination.** Style (page number, offset/limit, cursor, next URL), maximum page size, stable
    sort order.
14. **Rate limits and errors.** Requests per second or minute, 429 behaviour and `Retry-After`,
    maximum response size, error body format, timeouts.
15. **A sandbox or test project** we can run the contract tests below against.

### How the adapter builds a route

`getRoute(id)` runs the `getRoute` operation:

1. `cable`: one request (`{{id}}` = the tenant id). `root` selects the cable object; `vars` pulls values
   later requests need (`{{vars.name}}`); `fields` map the route-level values; `geometry` is the cable
   line (GeoJSON geometry or a coordinates array, WGS84 lon/lat).
2. `structures`: a paged collection; each item becomes a structure (kind via `kindMap`, span type via
   `spanTypeMap`, lengths converted to feet with `units`).
3. `slack` (optional): each item adds its length to the structure it names (`attach.by: structureRef`)
   or to the nearest structure within `attach.maxDistanceFt` (`attach.by: nearest`).
4. `splices` (optional): each closure becomes that structure's `splice` (id, coil, reel change, mark
   start and direction, fiber type after), attached the same two ways. Unattached items are warnings.
5. Ordering: `order: sequence | geometry | given` (default: sequence when every structure has one, else
   geometry). `cable.fields.aEndStructureId` picks the A end (the list is reversed when it is last).
   Spans: recorded when present, else chainage along the cable line, else great-circle distance.
6. The result is validated with the PlantRoute schema (`src/plant/schema.ts`); a route that does not
   validate is an error, not a guess. Import warnings are kept in `route.meta.importWarnings`.

`listRoutes(query)` and `findRoutes(hint)` map list items to route summaries (validated with zod).
Without a `findRoutes` operation, `findRoutes` uses `listRoutes` and ranks locally on cable id and A / B
names (the same explainable score as the other providers).

### Mapping file schema

Top level:

| key | type | meaning |
|---|---|---|
| `version` | `1` | schema version |
| `label` | string | shown in `status` |
| `fake` | boolean | test doubles only; refused unless the provider is built with `allowFake` |
| `headers` | object | sent on every request; auth goes here, e.g. `{"<header>": "<scheme> {{token}}"}` |
| `http` | object | `timeoutMs` (default 15000), `retries` (2, max 5), `retryBaseMs` (500), `maxPages` (50), `maxResponseBytes` (20 MB), `minIntervalMs` (250, spacing between requests for rate limits) |
| `operations.listRoutes` | list op | required |
| `operations.findRoutes` | list op | optional; placeholders `{{cableId}} {{fiberId}} {{locationA}} {{locationB}} {{text}}` |
| `operations.getRoute` | route op | required |

A **request** is `{ method: "GET" | "POST", path, query?, headers?, body? }`. `path` is relative to
`VETRO_BASE_URL` (no scheme or host). Placeholders: `{{id}} {{query}} {{page}} {{offset}} {{limit}}
{{cursor}} {{vars.X}}` and `{{token}}`, which is allowed **only** in headers and query values. Path
values are URL-encoded; empty query values are dropped.

**Pagination** (`pagination.style`): `none`; `page` (`pageParam`, `sizeParam`, `pageSize`,
`firstPage`); `offset` (`offsetParam`, `limitParam`, `pageSize`); `cursor` (`cursorParam`,
`nextCursor` selector, optional `sizeParam` / `pageSize`); `next-url` (`nextUrl` selector; the next URL
must stay under the base URL). Paging stops on an empty or short page, a missing cursor, or `maxPages`
(then it is an error, not a silent truncation).

A **list op**: `request`, `pagination`, `items` (selector to the list in each page), `fields`: `id`,
`name`, `cableName`, `aEnd`, `bEnd`, `lengthFt`, `structures`.

A **route op**: `cable` (`request`, `root`, `vars`, `fields`: `name`, `routeName`, `fiberType`,
`count`, `helixFactorPct`, `sagPct`, `spec`, `groupIndex1310` / `1550` / `1625` / `1650`, `aEndName`,
`bEndName`, `aEndStructureId`, `ifcFt`, `entranceCoilFt`, `geometry`); `structures` (collection with
`fields`: `id`, `kind`, `label`, `sequence`, `spanFt`, `spanType`, `spanCableFt`, `riserFt`,
`slackFt`, `mark`, `markOut`, `patch`, `note`, and a point as `lat` + `lon`, `coordinates` ([lon, lat])
or `geometry` (GeoJSON Point); plus `kindMap`, `defaultKind`, `spanTypeMap`, `spanRef: arriving |
leaving`); `slack` (collection, `fields`: `structureRef`, `lengthFt`, point; `attach`); `splices`
(collection, `fields`: `structureRef`, `id`, `coilFtEachSide` or `coilFtTotal` (one of them;
`coilFt` is a deprecated alias of `coilFtEachSide`), `reelAfter`, `markStart`, `markDir`,
`fiberTypeAfter`, `note`, point; `attach`); `order`; `maxOffsetFt` (default 300); `defaults`
(`fiberType`, `helixFactorPct`, `helixTolPct`, `sagPct`, `markTolPct`, `groupIndex`, `ifcFt`,
`entranceCoilFt`: the cable data sheet values when the tenant does not store them).

A **field** is a selector string or an object `{ path?, const?, default?, map?, units?: ft | m | km |
mi, scale?, type?: number | string | boolean }`. Selectors: `a.b.c`, `a[0]`, `a[-1]`, `a[*]`,
`a["odd key"]`, `$` for the root. `units` converts a length to feet; `map` translates codes
(case-insensitive).

#### Skeleton

Every value is `<from tenant docs>` (the adapter refuses a mapping that still has one). Keys that do not
apply are deleted, not left blank.

```json
{
  "version": 1,
  "label": "<from tenant docs>",
  "headers": {
    "<from tenant docs>": "<from tenant docs> {{token}}"
  },
  "http": {
    "timeoutMs": "<from tenant docs>",
    "retries": "<from tenant docs>",
    "retryBaseMs": "<from tenant docs>",
    "maxPages": "<from tenant docs>",
    "maxResponseBytes": "<from tenant docs>",
    "minIntervalMs": "<from tenant docs>"
  },
  "operations": {
    "listRoutes": {
      "request": {
        "method": "<from tenant docs>",
        "path": "<from tenant docs>",
        "query": {
          "<from tenant docs>": "<from tenant docs> {{query}}"
        }
      },
      "pagination": {
        "style": "<from tenant docs>",
        "pageParam": "<from tenant docs>",
        "sizeParam": "<from tenant docs>",
        "pageSize": "<from tenant docs>",
        "firstPage": "<from tenant docs>"
      },
      "items": "<from tenant docs>",
      "fields": {
        "id": "<from tenant docs>",
        "name": "<from tenant docs>",
        "cableName": "<from tenant docs>",
        "aEnd": "<from tenant docs>",
        "bEnd": "<from tenant docs>",
        "lengthFt": {
          "path": "<from tenant docs>",
          "units": "<from tenant docs>"
        },
        "structures": "<from tenant docs>"
      }
    },
    "findRoutes": {
      "request": {
        "method": "<from tenant docs>",
        "path": "<from tenant docs>",
        "query": {
          "<from tenant docs>": "<from tenant docs> {{cableId}}"
        }
      },
      "pagination": {
        "style": "<from tenant docs>"
      },
      "items": "<from tenant docs>",
      "fields": {
        "id": "<from tenant docs>",
        "name": "<from tenant docs>",
        "cableName": "<from tenant docs>",
        "aEnd": "<from tenant docs>",
        "bEnd": "<from tenant docs>"
      }
    },
    "getRoute": {
      "cable": {
        "request": {
          "method": "<from tenant docs>",
          "path": "<from tenant docs> {{id}}"
        },
        "root": "<from tenant docs>",
        "vars": {
          "cableKey": "<from tenant docs>"
        },
        "fields": {
          "name": "<from tenant docs>",
          "routeName": "<from tenant docs>",
          "fiberType": "<from tenant docs>",
          "count": "<from tenant docs>",
          "spec": "<from tenant docs>",
          "helixFactorPct": "<from tenant docs>",
          "sagPct": "<from tenant docs>",
          "groupIndex1310": "<from tenant docs>",
          "groupIndex1550": "<from tenant docs>",
          "aEndName": "<from tenant docs>",
          "bEndName": "<from tenant docs>",
          "aEndStructureId": "<from tenant docs>",
          "ifcFt": "<from tenant docs>",
          "entranceCoilFt": "<from tenant docs>",
          "geometry": "<from tenant docs>"
        }
      },
      "structures": {
        "request": {
          "method": "<from tenant docs>",
          "path": "<from tenant docs> {{vars.cableKey}}"
        },
        "pagination": {
          "style": "<from tenant docs>"
        },
        "items": "<from tenant docs>",
        "fields": {
          "id": "<from tenant docs>",
          "kind": "<from tenant docs>",
          "label": "<from tenant docs>",
          "sequence": "<from tenant docs>",
          "spanFt": {
            "path": "<from tenant docs>",
            "units": "<from tenant docs>"
          },
          "spanType": "<from tenant docs>",
          "riserFt": "<from tenant docs>",
          "slackFt": "<from tenant docs>",
          "mark": "<from tenant docs>",
          "markOut": "<from tenant docs>",
          "patch": "<from tenant docs>",
          "geometry": "<from tenant docs>"
        },
        "kindMap": {
          "<from tenant docs>": "<from tenant docs>"
        },
        "spanTypeMap": {
          "<from tenant docs>": "<from tenant docs>"
        },
        "spanRef": "<from tenant docs>"
      },
      "slack": {
        "request": {
          "method": "<from tenant docs>",
          "path": "<from tenant docs> {{vars.cableKey}}"
        },
        "items": "<from tenant docs>",
        "fields": {
          "structureRef": "<from tenant docs>",
          "lengthFt": {
            "path": "<from tenant docs>",
            "units": "<from tenant docs>"
          },
          "geometry": "<from tenant docs>"
        },
        "attach": {
          "by": "<from tenant docs>",
          "maxDistanceFt": "<from tenant docs>"
        }
      },
      "splices": {
        "request": {
          "method": "<from tenant docs>",
          "path": "<from tenant docs> {{vars.cableKey}}"
        },
        "items": "<from tenant docs>",
        "fields": {
          "structureRef": "<from tenant docs>",
          "id": "<from tenant docs>",
          "coilFtTotal": "<from tenant docs>",
          "coilFtEachSide": "<from tenant docs>",
          "reelAfter": "<from tenant docs>",
          "markStart": "<from tenant docs>",
          "markDir": "<from tenant docs>",
          "fiberTypeAfter": "<from tenant docs>",
          "geometry": "<from tenant docs>"
        },
        "attach": {
          "by": "<from tenant docs>",
          "maxDistanceFt": "<from tenant docs>"
        }
      },
      "order": "<from tenant docs>",
      "maxOffsetFt": "<from tenant docs>",
      "defaults": {
        "fiberType": "<from tenant docs>",
        "helixFactorPct": "<from tenant docs>",
        "helixTolPct": "<from tenant docs>",
        "sagPct": "<from tenant docs>",
        "markTolPct": "<from tenant docs>",
        "groupIndex": {
          "1310": "<from tenant docs>",
          "1550": "<from tenant docs>"
        },
        "ifcFt": "<from tenant docs>",
        "entranceCoilFt": "<from tenant docs>"
      }
    }
  }
}
```

### Splice coil footage

A closure's stored coil is recorded two ways in the wild, and the difference is the coil length itself
(on a 100 ft total, 50 ft of sheath placed wrong). PlantRoute says which:

| field | meaning | model |
|---|---|---|
| `coilFtEachSide` | coil stored on each side of the case | that much before the splice point and that much after |
| `coilFtTotal` | all the coil stored at the closure | split evenly, half before and half after the splice point |
| `coilFt` | deprecated alias of `coilFtEachSide` (the Backscatter scenarios' convention) | as `coilFtEachSide`, with a validation warning |

Give one per splice (two is a validation error). The worked math in every locate result says which
field was used at each closure it walks past, e.g. `SC-FD: coilFtTotal 100 ft at the closure, split
evenly: 50 ft each side`.

### Multi-cable strand paths

A strand rarely stays in one cable: a feeder fiber is spliced at a closure into a distribution cable
with a different count, fiber type, helix factor and group index. PlantRoute already models this: a
splice can start a new cable section with `splice.cableAfter: { name, fiberType, count?,
helixFactorPct, helixTolPct?, sagPct?, groupIndex?, spec? }`. Every section gets its own helix (and
calibration fits each cable's helix separately), group index, sag allowance and helix tolerance, and
the jacket marks restart on the new cable's reel (`reelAfter`, `markStart`, `markDir`).

Today the adapter builds single-cable routes (`getRoute`). To build a strand's multi-cable path, the
mapping will need a strand-trace operation. From the tenant docs we need, and the mapping must supply:

1. **A way to ask for a strand's path**: by cable id plus fiber number (tube / fiber color or
   position), or by a circuit / service / port id; the request, its parameters and pagination.
2. **The ordered list of cable sections** the strand runs in, from the A-end port to the B-end port.
   For each section:
   - the cable id (to fetch that cable's spec, geometry, structures, slack and closures with the
     existing `getRoute` sub-operations, `{{vars.sectionCableId}}`);
   - the strand's fiber number in that cable;
   - where on that cable the strand enters and leaves: the entry and exit closures (or structures),
     since a strand often uses only part of a cable between two closures;
   - which way the strand runs along that cable's geometry (with it or against it).
3. **The strand's splice records at each closure**: closure id and location, in-cable / in-fiber,
   out-cable / out-fiber, and the kind (fusion splice, mechanical splice, connector or patch panel).
   Closures on the path where this strand is not spliced (it expresses through) are not events on
   its trace, but their stored coil is still sheath, so they are needed too.
4. **The cable spec per section**: fiber type, count, group index and helix factor if stored (else
   they come from `defaults` keyed by cable spec or name), aerial or underground placement per span.
5. **The two ends**: the FDP / port at each end, and the IFC length and entrance coil at each hut if
   stored.
6. **Jacket marks per section** if stored (reel id, marks at structures and at closures, direction).

How the adapter will assemble it (so the mapping can be written against a fixed target):

- Walk the sections in order. For each, take its structures between the entry and exit closure (in
  the strand's direction of travel), with slack loops and closures attached as for `getRoute`.
- The closure where two sections meet is one structure: it ends one section and starts the next. Its
  `splice` gets the closure id, the coil (`coilFtEachSide` or `coilFtTotal`), the next section's spec
  as `cableAfter`, and the next section's reel as `reelAfter` / `markStart` / `markDir`.
- `route.cable` is the first section's spec; `aEnd` / `bEnd` are the strand's end ports.
- The result goes through the same PlantRoute validation (one coil field per splice, one name per
  cable section, a reel for every new cable, and so on).

Planned mapping keys (to be confirmed against the docs, not implemented until then):
`operations.traceStrand = { request, pagination?, items, fields: { cableId, fiber, entryStructureId,
exitStructureId, entryClosureId, exitClosureId, reversed, spliceKind }, section: <the getRoute
cable / structures / slack / splices operations, templated with {{vars.cableId}}> }`.

### Safety built in

- Route ids and every value placed in a request path are restricted to letters, digits and
  `_ . : -` (no slash, percent, space, or a `.` / `..` segment), then strictly percent-encoded; a
  template path with a dot segment or an encoded slash is refused. List items whose ids fail the rule
  are not listed.
- Paths cannot leave `VETRO_BASE_URL`; redirects are not followed; next-page URLs must stay on it.
- The token goes only where the mapping puts `{{token}}` (headers or query) and is redacted, in plain
  and URL-encoded form, from every error, status and log line (including server bodies that echo it).
- Timeouts per request, bounded retries (408, 425, 429, 5xx, network errors, timeouts) with
  exponential backoff and jitter, `Retry-After` honoured up to 10 s, a response size limit read as a
  stream, a page limit, a minimum spacing between requests.
- Every mapped result is validated before use; a failing route is an error with the reasons listed.

### Contract-test checklist (against a sandbox tenant, before `ready` is trusted)

1. Bad token: every operation fails with HTTP 401/403, the token appears nowhere in the error or logs.
2. `listRoutes` returns the expected number of cables across pages; ids are stable between calls.
3. `findRoutes` with a known cable id and its A / B site names ranks that cable first.
4. `getRoute` on 3 known cables (one aerial, one with UG and a bridge, one with a mid-span closure):
   - structure count and order A to B match the VETRO map and the as-built print;
   - total ground length within 1% of VETRO's cable length; 3 spot-checked spans within 2 ft;
   - every slack loop attached to the right pole with the right length (units!);
   - every splice closure on the right structure; reel changes and fiber-type changes only where the
     docs say closures carry them;
   - recorded jacket marks present where VETRO has them, and `checkRoute` gives no mark warnings;
   - a known pole's lat/lon matches the VETRO map (CRS check).
5. Locate a known event: a splice case visible on a real .sor of that cable lands at that closure
   (and auto calibration, if it runs, reports a helix within the data sheet range).
6. Rate limits: a burst gets 429 with `Retry-After`, the adapter waits and succeeds within `retries`.
7. A slow endpoint times out at `timeoutMs`; an oversized response is refused at `maxResponseBytes`.
8. Restart with the token in `VETRO_TOKEN_FILE` only; `status` reads ready and shows no token.

The adapter's own tests (`test/plant-vetro.test.ts`) run the same checks against a local fake server
with a mapping marked `fake: true`; those endpoints and fields are invented and are not VETRO's.

## GeoJSON exports (no token)

A GeoJSON export from the VETRO UI feeds the same PlantRoute through the file provider, with no token. Run `npx tsx src/cli.ts geojson inspect <export.geojson>` to list the fields the tenant really uses, write a mapping (schema: `GeoJsonMappingSchema` in `src/plant/providers/file.ts`; example: `examples/geojson/fictional-mapping.json`), then `npx tsx src/cli.ts geojson import <export.geojson> --mapping <map.json> --out <ROUTES_DIR>`, or place `<name>.geojson` and `<name>.mapping.json` together in `ROUTES_DIR`. The field names in the mapping come from the inspected export, never from assumptions.
