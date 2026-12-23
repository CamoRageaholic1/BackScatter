# Quickstart: from nothing to a fault answer

About five minutes once Docker has built the image. At the end you will have BackScatteR running on your own computer, an OTDR trace uploaded, and a plain-language answer: where the light stops, whether that is a break, and what to do next.

You need Docker with Compose, `curl` and `jq` (`jq` only trims the output; leave it out and you get the full JSON). Nothing is sent off your computer: with the settings below the AI is off and every answer is computed by code.

An OTDR (optical time-domain reflectometer) is the instrument that sends light down a fiber and records what comes back; a `.sor` file is its saved trace. Terms are in the [glossary](glossary.md).

## 1. Start the service

From a copy of this repository:

```sh
cp .env.example .env
mkdir -p secrets
docker compose up -d --build --wait
```

The first build downloads the Node base image and the npm packages, so it needs internet and is the slow step. Later starts take seconds.

`.env` can stay exactly as copied: every setting has a default, and the Compose file starts the service in `AUTH_MODE=local`, which needs no key and answers only this computer ([auth.md](auth.md)). `secrets/` is the folder for key files; it stays empty here.

Check that it is up:

```sh
curl -s http://127.0.0.1:8080/healthz
```

You should see:

```json
{"ok":true}
```

`--wait` returns when the first health check has passed, which can take about 30 seconds after the build. If it ends with an error, `docker compose logs` says why.

## 2. Upload a trace

The repository carries sample traces in `test/fixtures/sor/`. Use `demo_ab.sor`. It is a public sample file from an open-source OTDR parser project, kept in the repository to test the reader. It is not from any real network (see `test/fixtures/sor/README.md`).

```sh
ID=$(curl -s -F file=@test/fixtures/sor/demo_ab.sor http://127.0.0.1:8080/v1/traces | jq -r .id)
echo "$ID"
```

You should see this id. It is the first 16 characters of the file's SHA-256, so the same file always gets the same id:

```
d22b697f4a80db24
```

The service has now read the file in a worker thread, found its events (the connectors, splices, bends and the end of the fiber) and kept the trace in memory for 60 minutes (`TRACE_TTL_MIN`).

## 3. Ask where the fault is

Tell it how long the fiber should be. This is the one number that turns "where the light stops" into "that is a break". Here we pretend the records say 60,000 meters (about 196,850 ft); the sample really ends near 50,728 m.

```sh
curl -s -H 'content-type: application/json' \
  -d "{\"trace_id\":\"$ID\",\"expected_length_m\":60000}" \
  http://127.0.0.1:8080/v1/ask | jq -r '.outcome, .headline, .grade.summary, .nextSteps[0]'
```

You should see:

```
break
Break: the light ends at 166,430 ft (31.52 mi) (+/- 334 ft), 30,420 ft (5.76 mi) short of the expected length (196,850 ft (37.28 mi)), event sor-5.
FAIL: the fiber ends at 166,430 ft, short of the expected length (196,850 ft): no continuity (break).
Look for a break about 166,430 ft (31.52 mi), within +/- 334 ft.
```

That is the answer: the event (`sor-5`, the end of the light), its distance on the instrument's display, the plus or minus, the pass or fail verdict and the first next step. Distances are in feet because `DEFAULT_UNITS` is `ft`. Add `"units":"m"` to the JSON body for meters: the headline then reads `Break: the light ends at 50.728 km (+/- 101.9 m), 9,272.1 m short of the expected length (60.000 km), event sor-5.`

The sample has no launch cable (the known-good cable between the instrument and the fiber under test), so the distance past the launch cable equals the display distance. With a launch cable the answer gives both.

### The same trace, a different expected length

Say the records had said 50,700 m instead:

```sh
curl -s -H 'content-type: application/json' \
  -d "{\"trace_id\":\"$ID\",\"expected_length_m\":50700}" \
  http://127.0.0.1:8080/v1/ask | jq -r '.outcome, .headline'
```

```
reaches_expected
No break found: the fiber reaches its expected length (166,339 ft (31.50 mi)). The largest event is a loss (a splice or a bend), event sor-2, at 41,704 ft (7.90 mi) (+/- 334 ft), under its limits.
```

A healthy fiber gets "No break found", never an invented break. Leave `expected_length_m` out and the answer is `end_of_fiber`: where the light stops, "not proof of a break". Give the length whenever you know it: without it a fiber can read `NOT GRADED`, because nothing says where it should end. For your own shots, set the OTDR's range to 1.5 to 2 times the fiber length (with a pulse of 5 us or more at least 2 times): the trace should go on for at least 4 pulse widths past the end of the fiber.

### Is the AI involved?

Not here. Check:

```sh
curl -s -H 'content-type: application/json' \
  -d "{\"trace_id\":\"$ID\",\"expected_length_m\":60000}" \
  http://127.0.0.1:8080/v1/ask | jq -c '{deterministic, fallback, model}'
```

```json
{"deterministic":true,"fallback":false,"model":null}
```

`deterministic: true` means code produced the whole answer. Turning the optional AI agent on adds a model that reads a technician's note; it never changes the distances or the verdict ([models.md](models.md), [architecture.md](architecture.md)).

## 4. See it on the page

Open <http://127.0.0.1:8080> in a browser on the same computer and drop `test/fixtures/sor/demo_ab.sor` on it. You get the trace plot, the event table, the fault and the verdict. Type `196850` in the "Expected fiber length" box (the box is in the unit shown beside it, feet by default) to get a break answer like the one above.

The page and the API are the same service. To delete a trace from the page, press Delete in its row of the trace list, then Delete it (the key needs the `locate` scope); or use the API (below), or wait for the 60 minutes to pass.

## 5. Clean up

Delete the trace now (the API answers `204`, and the same id then gives `404`):

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE http://127.0.0.1:8080/v1/traces/$ID
```

Stop the service:

```sh
docker compose down
```

Traces were in memory only, so stopping the service forgets them.

## If something does not work

| You see | Why | What to do |
|---|---|---|
| `curl: (7) Failed to connect` | The container is not up yet, or the build failed | `docker compose ps`, then `docker compose logs` |
| `421 host_not_allowed` | You opened the service by a name other than `localhost` or `127.0.0.1` | Use `http://127.0.0.1:8080` |
| `403 not_local` | The request came from another machine | `AUTH_MODE=local` serves this computer only; keep the port on `127.0.0.1` in `docker-compose.yml` |
| `401 unauthorized` | Your `.env` sets `AUTH_MODE=apikey` | Send `Authorization: Bearer <key>` with a key from `API_KEYS`, or remove `AUTH_MODE` from `.env` |
| `415 not_sor` | The file is not an OTDR `.sor` file | Use a file saved by the instrument, or `demo_ab.sor` |

Every error is JSON with a `code`, a plain message and a `request_id`. The full list is in [operations.md](operations.md#troubleshooting).

## Next

- Run it for a team, behind a sign-in: [auth.md](auth.md), [eks.md](eks.md), [configuration.md](configuration.md).
- How it works and where data lives: [architecture.md](architecture.md), [data-handling.md](data-handling.md).
- Run it day to day: [operations.md](operations.md).
- Every route: [api.md](api.md). Labels, measurements, pass / fail and reports: the guides in this folder.
