# Glossary

Two readers use BackScatteR: people who know fiber and not IT, and people who know IT and not fiber. This page defines the words each side is likely to be missing. Terms are alphabetical within each table.

## Fiber terms, for IT readers

| Term | What it means |
|---|---|
| **APC** (angled physical contact) | A fiber connector whose end face is polished at an angle (8 degrees), so reflected light is sent into the cladding instead of back down the core. An APC connector reflects far less than a UPC one, so it has a stricter reflectance limit (-55 dB in the default TIA-568.3-E profile, -60 dB in the ISO/IEC 14763-3 one). A good APC connector can read as "no reflection" on a trace. |
| **Backscatter** | The tiny fraction of the test light that scatters back toward the instrument all along the fiber. An OTDR draws it as the trace: a slowly falling line, with steps where light is lost and spikes where it is reflected. |
| **Cannot tell** | The answer when one trace cannot show whether the fiber reaches its expected length or breaks short of it: the light fades into the noise, a reflection's receiver tail hides the fiber after it, the shortfall is inside what the pulse can resolve, or the record ends before the trace comes down to the noise floor (the range set shorter than the fiber: the light is seen to the end of the record and no further). It is never a break and never a pass (`continuity: cannot_tell`, grade not graded). Shoot a shorter pulse, or from the far end; when the record ends first, shoot again with a longer range (at least twice the whole length, launch and receive cables included). The answer also gives the stretch the end can be in: see Range (one-sided). |
| **Dead zone** | The stretch right after a strong reflection (the first connector, for example) where the instrument's receiver is blinded and cannot measure anything. A shorter pulse gives a shorter dead zone. This is why a launch cable is used. |
| **Display distance** | The distance as the instrument shows it, counted from its own port, using the IOR set on the unit. BackScatteR also gives the **distance past the launch cable**, counted from where the launch cable ends. |
| **Event** | A point on the trace where the light changes: a connector, a splice, a bend, a break, or the end of the fiber. BackScatteR picks the one that is the fault. |
| **Expected length** | The length the fiber should have past the launch cable, from the records. It is the one number that lets BackScatteR say "break": if the trace shows the light falling to the noise and staying there well short of it, that is a break. If the trace cannot show either way (the light fades into the noise, or a reflection's tail hides the fiber after it, or the shortfall is inside what the pulse can resolve), the answer is "cannot tell", never a break and never a pass. And BackScatteR says the fiber reaches it only when the trace proves light there: backscatter seen without a gap, or a reflection measured in the samples, never the event table's end marker on its own. Without it the answer is only "where the light ends". |
| **Gainer** | A splice that looks as if it adds light (a negative loss) when read from one end. It happens where two different fibers meet, because the second backscatters more than the first. A one-way reading cannot tell it from a bad splice; the true loss needs shots from both ends, averaged ([when not to go by the average](multi-trace.md#bidirectional-average-bidirts)). BackScatteR flags a "Possible gainer" at low confidence and says to shoot from the other end. |
| **Ghost** | A false event: an echo of a strong reflection, appearing at twice its distance. A person can label it `ghost` so the analysis ignores it. |
| **IOR** (index of refraction, also called group index) | The number the instrument uses to turn the light's travel time into distance. If the IOR set on the unit is wrong, every distance is off by the same proportion. BackScatteR reads distances as the unit shows them and does not correct the IOR. |
| **Launch cable** | A known-good length of fiber between the instrument and the fiber under test. It moves the first connector out of the dead zone so it can be measured, and distances are counted past its end. A **receive (tail) cable** does the same at the far end. |
| **Loss** | Light lost at an event, in decibels (dB). A splice should lose a fraction of a dB; a bad one or a bend loses more. |
| **ORL** (optical return loss) | The total light reflected back from the whole fiber, in dB. |
| **OTDR** (optical time-domain reflectometer) | The instrument that sends short pulses of light down a fiber and records what comes back, against time and so against distance. It is how a fault is found without cutting the fiber. |
| **Pulse width** | How long each test pulse is, in nanoseconds. A longer pulse reaches further but blurs events together and lengthens the dead zone. It also sets the plus or minus on a distance. |
| **Range (one-sided)** | Where the trace cannot place a break closer than a stretch (a reflection's tail hides the fiber after it, the light is proven only to an earlier point, or the trace is still over the noise floor past the end, so the break can be as late as a pulse width before the floor), the answer gives that stretch apart from the plus or minus: `range_from_m` and `range_to_m`, the shot's plus or minus included at each side. The plus or minus itself is always the shot's own. A cannot-tell answer (the far end is not confirmed, and it is not a break either) carries the same range, on the same surfaces: the fiber's `events.csv` end row, the fiber PDF, the cable batch and MCP; its words give the far side. Start digging at the near end of the range. |
| **Reflectance** | How much of the light an event reflects back, in negative dB. Closer to zero is a stronger reflection. A clean break or an open connector reflects strongly (the end of the sample trace in the [quickstart](quickstart.md) reads -16.7 dB); connector limits are far lower, from -35 dB (UPC) to -55 dB (APC). |
| **`.sor` file** | The file an OTDR saves: the settings, the samples of the trace and the instrument's own list of events (the SR-4731 format). |
| **UPC** (ultra physical contact) | A fiber connector with a domed, polished, flat-on end face. It reflects more than an APC connector, so its limit is looser (-35 dB in the default TIA-568.3-E profile). |

## IT terms, for fiber technicians

| Term | What it means |
|---|---|
| **API key** | A long random string a script or program sends to prove it may use the service. BackScatteR keeps only a hash of each key, never the key itself. |
| **Audit log** | A file (or standard output) with one line for each action that matters (an upload, an ask, a label, a delete, a download) and each refused request: who, which trace, when, and the client's address on a write or a refusal. It holds no file text. |
| **Bedrock Mantle** | The Amazon endpoint that serves hosted AI models through an OpenAI-style interface. It is one of the two AI providers BackScatteR can use; the other is the Anthropic API. |
| **Deterministic** | The same file always gives the same answer. Everything BackScatteR measures and decides is deterministic; the AI only reads a note and explains. |
| **JWKS** (JSON Web Key Set) | A public list of keys that a vendor publishes so anyone can check a token's signature. BackScatteR fetches the list for your sign-in gate to confirm that a token is genuine. It carries no trace data. |
| **Liveness and readiness checks** | Two questions a platform asks a service: "is the process running?" and "is it ready for traffic?". BackScatteR answers the first at `/healthz` (always `200` while the process answers) and the second at `/healthz?ready=1` (`503` while it starts, shuts down or cannot reach its database). |
| **MCP** (Model Context Protocol) | A standard way for AI assistants such as Claude Desktop or Claude Code to call a service's tools. BackScatteR offers its trace analysis as MCP tools, over HTTP at `/mcp` or over a local process. |
| **Non-authoritative AI** | The model's output is never taken as the answer by itself. Code checks what it reports against what the tools computed, and if the two differ the code's answer is the one returned. |
| **Rate limit** | A cap on how fast one key can call the service. Each request costs tokens from a bucket that refills over time. A request with an empty bucket is refused with `429` and a `Retry-After` header. |
| **Scope** | A permission attached to a key or a signed-in account. `read` covers viewing, measuring, grading and downloads; `locate` covers uploading, labeling, deleting and MCP (the name is historical); `ask` covers the AI agent and the second opinion. |
| **Sign-in gate** | A service in front of BackScatteR (an AWS load balancer, Cloudflare Access, Google IAP or oauth2-proxy) that signs people in with Entra ID or Google and attaches a signed token to every request. BackScatteR checks that token itself and never trusts plain identity headers. |
| **Signed token** | A short piece of text, made by the gate, that states who signed in and carries a signature only the gate could make. It expires. |
| **SHA-256** | A fingerprint of a file: the same bytes always give the same value and no two files should share one. A trace's id is the first 16 characters of it. |
| **TTL** (time to live) | How long something is kept. A trace lives `TRACE_TTL_MIN` minutes after upload (60 by default), then it is deleted. |
| **Untrusted data** | Text that came from a `.sor` file or from a technician's note. It could contain anything, including instructions aimed at an AI, so it is cleaned, labelled, and never treated as a command. |
| **Worker thread** | A separate thread inside the service that reads and analyzes a file, with a time limit, so a bad file cannot freeze the rest. |

## Words in an answer

The `outcome` field of a fault answer says what kind of answer it is:

| Outcome | Meaning |
|---|---|
| `break` | The trace shows the light ending well short of the expected length, at a clean end (a fall to the noise that stays there, judged at the latest the end can be: a pulse width before the samples first stand at the noise floor): a break. Where the trace cannot place the end closer than a stretch, the answer gives it (`range_from_m`, `range_to_m`) beside the shot's own +/-. |
| `end_of_fiber` | This is where the light ends, and it is not proof of a break: either no expected length was given, or the trace cannot tell (`continuity: cannot_tell`): the light fades into the noise short of the expected length, a reflection's tail hides the fiber after it, the shortfall is inside what the pulse can resolve, or the light is seen to the end of a record that ends before the trace reaches the noise floor (`end_of_record: true`). Never a pass. |
| `reaches_expected` | The fiber reaches its expected length. No break found. |
| `event_of_concern` | A loss or reflectance over or near its limit. Not a break. |
| `marked_fault` | A person marked this event as the fault. |
| `no_clear_fault` | No end of the light and nothing near a limit: no clear fault. |

Other words, such as the limit profiles and "pass" and "fail", are explained in [pass-fail.md](pass-fail.md); event labels in [labels.md](labels.md); cursor measurements in [measurements.md](measurements.md).
