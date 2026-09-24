# VETRO adapter

Status: **gated**. `src/plant/providers/vetro.ts` ships with **no VETRO endpoints, field names, auth
scheme or splice semantics**. It is a declarative HTTP adapter: everything tenant-specific lives in a
JSON mapping file that we write from the tenant's API docs once you supply them. Until the base URL,
the token and a mapping that validates are all present, the provider reports `ready=false` and its
`status` says exactly what is missing. Nothing on this page describes VETRO's API; the `<from tenant
docs>` values are the holes the docs fill.

## Configuration

| env | what |
|---|---|
| `VETRO_BASE_URL` | Tenant API base, e.g. `https://<from tenant docs>`. Must be https (http only for localhost, or with `VETRO_ALLOW_HTTP=true` for a lab proxy). Every request path is relative to it. |
| `VETRO_TOKEN` or `VETRO_TOKEN_FILE` | The API token, or a file holding it (preferred: a mounted secret). Never logged; redacted from every error. |
| `VETRO_MAPPING` | Path to the mapping JSON (schema below). |
| `PLANT_PROVIDERS` | Include `vetro` (default `backscatter,file,vetro`). |

Route ids from this provider are `vetro:<id from the tenant>`.

## What to pull from the tenant API docs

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

## How the adapter builds a route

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

## Mapping file schema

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

### Skeleton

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

## Splice coil footage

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

## Multi-cable strand paths (for when the tenant docs arrive)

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

## Safety built in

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

## Contract-test checklist (against a sandbox tenant, before `ready` is trusted)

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

## Until the API docs arrive: exports

A GeoJSON export from the VETRO UI can feed the same PlantRoute today through the file provider. Run `npx tsx src/cli.ts geojson inspect <export.geojson>` to list the fields the tenant really uses, write a mapping (schema: `GeoJsonMappingSchema` in `src/plant/providers/file.ts`; example: `examples/geojson/fictional-mapping.json`), then `npx tsx src/cli.ts geojson import <export.geojson> --mapping <map.json> --out <ROUTES_DIR>`, or place `<name>.geojson` and `<name>.mapping.json` together in `ROUTES_DIR`. The field names in the mapping come from the inspected export, never from assumptions.
