# Event labels and hand-added events

The engine reads each event from the trace: where it is, whether it reflects, how much it loses. A person often knows more. The non-reflective event at the patch panel is an APC connector. The first connector is the end of the launch cable. The spike at twice the distance of a strong reflection is a ghost. A label records that decision on the event, and the rest of the analysis uses it.

A person can also add an event the table missed, at a cursor. The service measures it from the samples.

Code: `src/trace/labels.ts` (roles, `validateLabels`, `applyLabels`, `labelsNote`), `src/tools/service.ts` (`setEventLabel`, `clearLabels`, `viewOf`), `src/tools/workbench.ts` (`addManualEvent`, `removeManualEvent`). Routes: [api.md](api.md#the-otdr-workbench). Tests: `test/workbench-e2e.test.ts`.

## What a label never changes

- **The measured values.** Position, loss and reflectance stay what the engine (or the OTDR, or the cursor) measured. A label changes what the event is taken to be, not what it measured.
- **The engine's analysis.** Labels are applied to a copy of the analysis every time the trace is read (`viewOf`). The stored analysis is untouched, so clearing a label restores the engine's reading exactly.

## Roles

| Role | Says | What it changes |
|---|---|---|
| `launch` | the end of the launch cable | The trace's launch becomes this event ("Set by hand"): the distance past the launch cable counts from here, the span starts here, multi-trace alignment starts the fiber here, and the shot-quality launch checks use it. The undetected-launch warning in `find_fault` is skipped. Graded as a connector (0.75 dB). |
| `patch` | a connector or patch | Fault pick and grading use the connector limit (0.75 dB), whatever it measured as. Reflectance is graded against the connector kind (`connector_kind`, `connector_kind_by_event`). Exception: an event the analysis flagged `possible-ghost` stays out of the grade whatever label it gets; inspect the connector itself. |
| `splice` | a splice | Splice limit (0.3 dB); a reflective one is graded as a mechanical splice. |
| `splitter` | known plant | Never a fault candidate. Graded against the profile's splitter loss when it has one, else not graded. The cable batch does not count its loss as damage. |
| `bend` | a real loss that is not a splice or connector | Held to the splice limit (0.3 dB). Stays a fault candidate. Grading: over the limit the fiber fails "as a bend"; under it, it passes with a note that a bend is not planned plant. An event with no loss reading is held to nothing: a bad connector labeled so can read PASS. |
| `fault` | the fault | `find_fault` answers with this event (outcome `marked_fault`); the automatic pick becomes the first alternative, and the refinements (far-end equipment, launch connector) do not move it. Grading fails it. |
| `end` | the far end of the fiber. With a receive cable: the event at the far end of that cable, never the last connector ([pass-fail.md](pass-fail.md#known-limits)) | `endM` moves to it; events past it are flagged `beyond-end` and are not fault candidates. The span ends here unless a receive cable start or length is given. The `.sor` export writes it as the end of fibre. |
| `ghost` | not a real event | Flagged `possible-ghost` and `ignored`: left out of the fault pick, the span, grading and the `.sor` export. The `ghosts` shot-quality finding drops to `info` once every ghost is labeled. This label is the only thing that takes the end of the light out of the fault pick: the analysis' own `possible-ghost` flag never does (a break at a ghost position is still the break). Use it only where the trace shows a reflection and the line of the fiber runs on behind it at the same height, long enough to see that there is no step down: a bad connector labeled so can read PASS ([pass-fail.md](pass-fail.md)). |

Rules, checked on every change (`validateLabels`; a failure is `400 invalid_label` with the reason):

- The event must be on the trace (an id from its event table, including `man-N` hand-added events). The OTDR front panel cannot be labeled.
- One launch, one far end, one fault. Setting one of these moves it: the previous event with that role loses it.
- The launch comes before the far end; the fault is past the launch and not past the far end (0.5 m tolerance).
- If the engine detected a launch, or its length was given when the file was loaded, and a person labels that event as something else (without labeling another launch), no launch cable is assumed, and the trace's launch note says so. Do that only if no launch cable was used: with one, a broken fiber can then read PASS ([pass-fail.md](pass-fail.md)).

## Where labels show

- Each labeled event carries `role` and the flag `user-label`. The trace carries `labels: [{ eventId, role, engineType, xM }]`, where `engineType` is what the engine had called it.
- Answers name them in one line, apart from the warnings: `Marked by hand: sor-3 at 3,000 m as connector / patch (engine: nonreflective).` This line is in the `/v1/ask` answer text and in the `find_fault` / `describe_event` tool outputs (`marked_by_hand`). `analyze_trace` lists the labeled events under `marked_by_hand`, with a note telling the model not to second-guess them.
- Reports: the PDF event table shows `id*` and "marked by hand"; the CSV has `role` and `marked_by_hand` columns; the `.sor` export writes the event with origin code M and the role in its comment ([reports.md](reports.md)).

## Hand-added events

`POST /v1/traces/:id/events` with `{ "x_m": 5000 }` adds an event at a cursor. `measureEventAt` ([measurements.md](measurements.md#a-hand-added-event)) measures it from the samples: the 5-point LSA loss, the reflectance when there is a peak, and the attenuation before it, with the worked steps and warnings.

- It is stored with an id `man-1`, `man-2`, ... (numbered after the highest one on the trace), `source: "manual"`, and the flags `user-marked` and `manual`. Its type is `reflective` or `nonreflective`; label it for anything else (`end`, `splice`, ...).
- The measured values are stored as measured and never recomputed, also after a restart with `PERSIST_DIR`.
- It is part of the trace from then on: the fault pick, grading, comparisons, the cable batch and the exports all see it. It can be labeled like any other event.
- A warning says when there is already an event at about that distance: label that one instead of adding a second.
- At most 100 per trace (`400 too_many_events`). A cursor off the trace is `400 invalid_request`.
- `DELETE /v1/traces/:id/events/man-1` removes it, and its label with it. Only hand-added events can be removed; an event from the file or the engine that is not real is labeled `ghost`, only where the trace shows no step down there and the line behind it is long enough to see that.

## Who can change them

A person, through the REST API: an API key with the `locate` scope, or a signed-in user whose `AUTH_USER_SCOPES` include `locate`. A read-only key gets `403 forbidden`. Labels and hand-added events change what the fault answer and the pass / fail verdict rest on, so they need the `locate` scope (the scope for uploading and editing a trace).

Not the AI. No MCP or agent tool sets, clears, adds or removes them. The MCP workbench tools (`grade_trace`, `trace_quality`, `measure_trace`, `compare_traces`, `cable_summary`) only read what is stored; `measure_trace` with `tool: "event"` shows what an added event would measure, and stores nothing. The agent surface has none of these tools.

Labels and hand-added events belong to the trace, and the trace belongs to the key (or signed-in account) that uploaded it. Another key sees `404 trace_not_found`. They expire with the trace (`TRACE_TTL_MIN`) and go with `DELETE /v1/traces/:id`. Uploading the same bytes again with the same key and the same `launch_m` keeps them. With another `launch_m` the file is analyzed again and every label and hand-added event that is still valid on the new analysis comes along (a label is kept when its event is still at the place it was, and it passes the same checks as setting it by hand with the labels already kept: a fault or far end must be past the end of the launch cable, and a launch label must match the `launch_m` given). If some cannot be kept, what happens depends on who is uploading. `POST /v1/traces` is a person's own upload: it goes ahead, answers `201` with `carried` (`labels_kept`, `labels_dropped` with event id, role and reason, `events_kept`), and the page shows a short note naming the labels that were dropped. The MCP `analyze_trace` tool and a `/v1/ask` upload are tools, and a tool can never remove a label: they are refused with `409 labels_would_be_lost`, naming the labels, and nothing is changed. Hand-added events are measured from the samples of the same bytes, so none is ever dropped.

## Audit

Every change writes one audit record (`AUDIT_LOG`), with the key id, the signed-in account's email behind a gate, the request id, the trace id and its sha256:

| Action | Recorded |
|---|---|
| `label` | `event_id` and `role`, or `role: "cleared"` when a label is cleared |
| `label` | `role: "cleared-all"` for `DELETE /v1/traces/:id/labels` |
| `event_add` | the new `event_id` |
| `event_remove` | the removed `event_id` |
| `upload` | an upload that replaced a trace with labels or hand-added events: `launch_m` (the length given), `labels_kept` (a count), `events_kept` (hand-added event ids) and `labels_dropped` (each an `event_id` and `role`) |
| `upload` with `ok: false`, `status: "labels_would_be_lost"` | the same fields, for a replace a tool tried (`/v1/ask` with a file, MCP `analyze_trace`) and was refused; nothing was changed |

Never file text, file names, keys or the reason text (only ids and role names).

## Example: an APC connector

APC (angled) connectors reflect very little, so an OTDR often reads one as non-reflective. The analysis then takes it for a splice.

The simulated link in `test/workbench-e2e.test.ts`: a 1 km launch cable, an APC connector at 3,000 m with 0.45 dB loss and no measurable reflection, a 0.08 dB splice at 5,000 m, the far end at 8,000 m, shot at 1550 nm.

1. Before labeling, the connector is graded as a splice: 0.45 dB fails the 0.3 dB splice limit, so the fiber fails, and the fault pick counts it as over its limit.
2. A person who knows the patch panel labels it:

   ```sh
   curl -s -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
     -d '{"event_id":"sor-3","role":"patch"}' http://127.0.0.1:8080/v1/traces/$ID/labels | jq .labels
   ```

   `sor-3` stands for the connector's id in this trace's event table (`GET /v1/traces/$ID`).
3. Now it is graded as a connector: 0.45 dB passes the 0.75 dB connector limit. The fault pick holds it to the connector limit too,. Its reflectance is graded against the connector kind; with `"connector_kind": "apc"` (or `connector_kind_by_event`) the APC limit applies, and a connector with no measurable reflection passes.
4. `DELETE /v1/traces/$ID/labels` (or `{"event_id":"sor-3","role":null}`) clears it: the event is graded as a splice again, exactly as the engine read it.
