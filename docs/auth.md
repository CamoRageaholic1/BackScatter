# Signing in

Five modes, set with `AUTH_MODE`:

| mode | who gets in | use it for |
|---|---|---|
| `proxy` | people signed in by your gate (Microsoft Entra ID and/or Google), plus any `API_KEYS` for scripts and MCP clients | the service online |
| `local` | anyone on this computer, no key | Docker on your own machine (the Compose default) |
| `lan` | anyone on the home network, no key, at the `LAN_HOSTS` names | a server at home, such as a Proxmox container |
| `apikey` | holders of a key in `API_KEYS` | a server without a sign-in gate, scripts only |
| `disabled` | anyone who can reach `127.0.0.1` | `npm run dev` |

The page shows an API key box only in `apikey` mode. Behind a gate it shows who is signed in; in `local` mode it shows "this computer", in `lan` mode "home network".

## Online: behind Entra ID or Google (`AUTH_MODE=proxy`)

The service does not run a login page of its own. A gate in front of it (a load balancer, Cloudflare Access, Google IAP or oauth2-proxy) signs people in with Entra ID or Google and adds a **signed** token to every request. The service checks that token's signature against the vendor's published keys, then its issuer, audience and expiry, and only then lets the request in. It never trusts plain identity headers such as `X-Forwarded-Email`, which anyone who reaches the service directly could send.

Pick the gate that matches where it runs:

| where it runs | gate | Entra ID | Google | `AUTH_PROXY` |
|---|---|---|---|---|
| AWS (ECS, EC2) behind an Application Load Balancer | ALB `authenticate-oidc` | yes | yes | `alb` |
| Anywhere, through Cloudflare (a tunnel is fine) | Cloudflare Access | yes | yes, both on one login page | `cloudflare` |
| Google Cloud (Cloud Run, GKE, Compute Engine) | Identity-Aware Proxy | via Google Workspace / Identity Platform | yes | `iap` |
| Your own server or Kubernetes, or Azure App Service / Container Apps | oauth2-proxy, or the platform's built-in authentication | yes | yes | `oidc` |

For all of them:

- Make the service reachable **only** through the gate (security group, private network, Cloudflare Tunnel, IAP-only ingress). The token check stops forged identities, but there is no reason to expose the port.
- Let these paths through the gate without sign-in: `/healthz` (health checks), the page's brand and font files (`/brand/*`, `/fonts/*`), the favicon and `/.well-known/security.txt` (the security contact, fixed text with no data; it must be readable without sign-in, and the Legal dialog calls it public). `/mcp` too if MCP clients connect with an API key.
- `TRUST_PROXY=<n>`, the number of proxies in front of the service (`1` behind one load balancer or one oauth2-proxy), so rate limits and the failed sign-in throttle see client addresses. `TRUST_PROXY=true` trusts every hop, which makes the left-most `X-Forwarded-For` entry the client address, and the client chooses that one: do not use it online (the service logs a warning at startup when it is set with `ENVIRONMENT=production`). A comma separated list of proxy addresses or ranges (`10.0.0.0/8`) also works. A hop count assumes the service is reachable only through the proxy: it reads the header from a peer on a loopback or private address (a load balancer in the same network) and ignores it from a peer on a public address (safe, but every client then counts as the proxy's own address: where the gate's proxy connects from a public address, use a list of its ranges), but another machine on your private network can still write the header itself. A list of proxy addresses or ranges is the stricter form: the header is read only from a peer inside the list. Upgrade note: `TRUST_PROXY=1` used to mean `true`; it now means one proxy hop. Behind two proxies set `2`.
- Optional: `AUTH_ALLOWED_DOMAINS=yourcompany.com` and/or `AUTH_ALLOWED_EMAILS=a@yourcompany.com,...` as a second check after the gate's own policy (required for Google ID tokens, see below). `AUTH_USER_SCOPES=read+locate` to take `ask` (the AI) away from signed-in users.
- `API_KEYS` stays optional: a request with an API key (`X-API-Key`, or `Authorization: Bearer <key>`) is checked as a key, everything else must carry the gate's token.

What the service checks, per gate (from each vendor's documentation):

### AWS Application Load Balancer (`alb`)

The listener rule authenticates with OIDC against Entra ID (issuer `https://login.microsoftonline.com/<tenant id>/v2.0`) or Google (`https://accounts.google.com`), then forwards. The ALB adds `x-amzn-oidc-data`, a JWT signed with ES256 by the load balancer (base64url with padding), whose header names the signing ALB (`signer`) and the IdP (`iss`).

```sh
AUTH_MODE=proxy
AUTH_PROXY=alb
AUTH_ALB_ARN=arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/backscatter/0123456789abcdef
AUTH_ALB_ISSUER=https://login.microsoftonline.com/<tenant id>/v2.0     # required in production: only this IdP (comma separated for two)
AUTH_ALB_CLIENT_ID=<the OIDC client ID on the listener rule>            # required in production: the token's client value must match
TRUST_PROXY=1
```

On EKS, `deploy/eks/deploy.sh` sets all of this from the Ingress it creates: see [eks.md](eks.md).

Checked: ES256 signature with the key for `kid` from `https://public-keys.auth.elb.<region>.amazonaws.com/<kid>` (GovCloud: the regional S3 bucket), `signer` equals `AUTH_ALB_ARN` (any ALB in the region signs with the same keys, so this is what makes it yours), `iss` is one of `AUTH_ALB_ISSUER` (`common`, `organizations` and `consumers` are refused), `client` is one of `AUTH_ALB_CLIENT_ID` (the OIDC client of your listener rule, which the ALB writes into the signed header), `exp`. In production the service does not start without `AUTH_ALB_ISSUER` and `AUTH_ALB_CLIENT_ID`; outside production they stay optional and the startup log says they are off. With Google as the IdP (`https://accounts.google.com`), the claims come from Google's user info: `email_verified` must be true and `hd`, the signed Workspace domain, must be in `AUTH_ALLOWED_DOMAINS` (or the account's address in `AUTH_ALLOWED_EMAILS`); one of the two is required, and a Google token is refused (`403`) when neither is set, whether or not an issuer is pinned.

Signing keys are fetched per key ID, and a token names its own key ID before it is trusted. So a fetch is spent only on a token whose signer, issuer and client are already the pinned ones, one caller address may spend 2 fetches a minute and all callers together 8, and the service holds at most 32 keys and 32 remembered unknown IDs. A key the service already holds is always served, whatever the budget, so unsigned tokens cannot lock out anyone whose key is known. A key ID the key server answers 404 for is a failed sign-in (`401`, counted by the same throttle as any other). A spent budget, a key server that cannot be reached, answers 403 or returns something that is not a key is `503 auth_unavailable` with `Retry-After`, which does not count as a failed sign-in: reload. Limit: while an attacker keeps the whole 8 fetches a minute spent from several addresses, a real new key ID (after AWS rotates keys) cannot be looked up and gets that 503; keys already held keep working. The account is `sub` from the IdP; the email shown is the IdP's `email` claim. With Entra, set the app registration to "Assignment required" so only assigned people get through. Set the rule's unauthenticated behavior to `authenticate` for the page; the ALB's session cookie is `SameSite=None`, which is why the service also refuses state-changing requests from other sites.

### Cloudflare Access (`cloudflare`)

Add Entra ID and/or Google as login methods in Zero Trust, create a self-hosted Access application for the hostname with a policy (for example, emails ending in your domain), and copy its Application Audience (AUD) tag.

```sh
AUTH_MODE=proxy
AUTH_PROXY=cloudflare
AUTH_CF_TEAM=<team name>            # or <team>.cloudflareaccess.com
AUTH_CF_AUD=<AUD tag>
```

Checked: `Cf-Access-Jwt-Assertion`, RS256 against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (fetched, not hard-coded), `iss` is your team domain, `aud` contains the AUD tag, `exp`. Add a Bypass policy for `/healthz` and the web page's `/brand` and `/fonts` files.

Cloudflare features that rewrite HTML, such as Email Address Obfuscation (on by default for a zone) and Rocket Loader, add a script to the page that its Content-Security-Policy blocks: the contact address in the Legal dialog would then show as "[email protected]". The page is sent with `Cache-Control: no-store, no-transform`, which asks Cloudflare not to rewrite it. If the address still shows that way, turn those features off for this hostname (a Configuration Rule).

### Google Cloud IAP (`iap`)

```sh
AUTH_MODE=proxy
AUTH_PROXY=iap
AUTH_IAP_AUDIENCE=/projects/<number>/global/backendServices/<id>     # or /projects/<number>/locations/<region>/services/<name> (Cloud Run)
AUTH_ALLOWED_DOMAINS=yourcompany.com                                  # optional: checked against the token's hd
```

Checked: `x-goog-iap-jwt-assertion`, ES256 against `https://www.gstatic.com/iap/verify/public_key-jwk`, `iss` is `https://cloud.google.com/iap`, `aud`, `exp` and `iat` (lifetime at most 10 minutes). IAP's IAM policy decides who gets in; the unsigned `x-goog-authenticated-user-*` headers are ignored.

### oauth2-proxy, App Service or Container Apps (`oidc`)

Here the gate passes the identity provider's own ID token, and the service checks it against Microsoft's or Google's keys.

```sh
AUTH_MODE=proxy
AUTH_PROXY=oidc
# Entra ID
AUTH_ENTRA_TENANT_ID=<tenant id GUID>
AUTH_ENTRA_CLIENT_ID=<app registration's Application (client) ID>
# and/or Google
AUTH_GOOGLE_CLIENT_ID=<number>-<id>.apps.googleusercontent.com
AUTH_ALLOWED_DOMAINS=yourcompany.com
# App Service / Container Apps built-in authentication (token store on):
# AUTH_PROXY_HEADER=x-ms-token-aad-id-token,x-ms-token-google-id-token
```

- oauth2-proxy: `--pass-authorization-header` (passes the ID token as `Authorization: Bearer`), `--pass-host-header`, `--skip-auth-route` for `/healthz`, `--api-route=^/v1/` so API calls get a 401 instead of a login redirect. One provider per instance; for Entra and Google on one login page, Cloudflare Access is simpler.
- Entra ID: checked RS256 against `https://login.microsoftonline.com/<tenant>/discovery/v2.0/keys`, `iss` is your tenant (`.../<tenant>/v2.0`, or the v1 `https://sts.windows.net/<tenant>/`), `tid` is your tenant, `aud` is your app, `exp` / `nbf`. The account is `oid`. `common`, `organizations` and `consumers` are refused. Microsoft's guidance is that `email` and `preferred_username` must not be used for authorization, so the control is your tenant plus **Assignment required** on the enterprise app; `AUTH_ALLOWED_DOMAINS` on top only narrows it.
- Google: checked RS256 against `https://www.googleapis.com/oauth2/v3/certs`, `iss` `https://accounts.google.com`, `aud` your client, `email_verified`, and `hd` (the Workspace domain) must be in `AUTH_ALLOWED_DOMAINS`, which is required: without it any Google account could sign in. Make the OAuth consent screen **Internal** as well.

ID tokens last about an hour; when the gate lets one expire, the page shows "Signed out: reload".

### Who a signed-in person is

Every preset reads the same few things from the signed token, and nothing from any other header. A person is the token's issuer plus their id at that issuer, never an email: the same email at Entra and at Google is two people, and an email given to a new hire is a new person. Their traces stay under the id the service has always given the account, so nothing moves. The organization claim is read for the organization mapping that comes later; today, with one organization per deployment (`ORG_SLUG`), nothing is decided by it. The Entra app roles decide one thing today: whether the person is an admin, through `AUTH_ADMIN_ROLE` ([Roles](#roles)).

| Preset | Issuer | Id at the issuer | Organization claim | Roles from the token |
|---|---|---|---|---|
| `alb` with Entra | the `iss` the load balancer signed (pinned) | `sub` (pairwise per app) | the tenant in that issuer | none |
| `alb` with Google | `https://accounts.google.com` | `sub` | `hd`, with a verified email | none |
| `cloudflare` | your team, `https://<team>.cloudflareaccess.com` | `sub` (`common_name` for a service token) | the email's domain only (weak) | none |
| `iap` | `https://cloud.google.com/iap` | `sub` | `hd` | none |
| `oidc` with Entra | `https://login.microsoftonline.com/<tenant>/v2.0` (a v1 token counts as the same) | `oid` | `tid` | `roles` (app roles); `groups` are ignored |
| `oidc` with Google | `https://accounts.google.com` | `sub` | `hd` (required) | none |

An Entra token whose `idp` names another identity provider is a guest from elsewhere; that is recorded too. Recreating the Entra app registration changes every pairwise `sub` an ALB sees, so every person would start again with no traces.

### Roles

Everyone signed in is a **member** and gets `AUTH_USER_SCOPES`. `AUTH_DEFAULT_ROLE=viewer` gives them the `read` scope only instead. A viewer can see their own traces, their samples and pictures, measure with the cursors, grade a fiber, check the shot quality, compare traces, run the cable batch and export the reports and files. Because grading, the cable batch and `PUT /v1/traces/:id/expected-length` need only `read`, a viewer can also set or clear a trace's expected length and record its latest grade. A viewer cannot upload, label, add or remove events, delete a trace, use MCP, ask the AI or get the AI second opinion. An **admin** gets the member scopes plus `admin`, which everything under `/v1/admin` needs: with a database, the usage statistics and the people list, where an admin turns an account off or on and erases one ([api.md](api.md#administrators)); without one those routes answer `409 database_required`. Nobody is an admin by default, and neither `AUTH_USER_SCOPES` nor `AUTH_DEFAULT_ROLE` can make everyone one. A person is an admin when:

- `AUTH_ADMINS` names them as `<issuer>|<subject>`, with the issuer and the id from the table above, or, for a Google account in a verified Workspace domain, as `google:<email>` (behind IAP, only a Google account, whose subject starts `accounts.google.com:`). An Entra email is never used: Microsoft's guidance is that email must not decide access, and an address can pass to a new hire. Examples:
  - `oidc` with Entra ID: `https://login.microsoftonline.com/<tenant>/v2.0|<oid>`, the person's object ID (Entra admin center, Users, the user, Object ID).
  - `alb` with Entra ID: `https://login.microsoftonline.com/<tenant>/v2.0|<sub>`. Here the subject is the pairwise `sub` Entra issues to the load balancer's app registration, not the `oid`, and the Entra admin center does not show it: it is in the ID token Entra issues to that app (sign in to the app and decode the token, or read the sign-in from the identity provider's side). The service does not show a signed-in person their own subject; once one admin exists, the people list (`GET /v1/admin/people`) shows every other person's issuer and subject in this form. Naming the first admin is still open: with `alb` name one by API key (`:admin`) or by an Entra app role (`AUTH_ADMIN_ROLE`, through `oidc`).
  - `cloudflare`: `https://<team>.cloudflareaccess.com|<sub>`. An admin named by a Cloudflare identity is reached through every login method the Access application allows, so restrict the Access application to the login methods you trust before you name an admin.
- or, with `oidc` and Entra ID, their token carries the app role named in `AUTH_ADMIN_ROLE` (create an app role such as `BackScatteR.Admin` and assign it). The value is compared exactly, case included.

The role is worked out again on every request from the signed token. An API key is an admin only with an explicit `:admin` in `API_KEYS`, and at startup the service logs which keys those are, by key id (never the key). In production with `AUTH_MODE=apikey` or `proxy` it also logs a line when nobody is an admin: a warning with a database (then nobody can read the usage statistics, list people, turn an account off or erase one), an info line without one (the admin routes then answer `409 database_required` anyway). The other modes have no admin: there `bsx stats` reads the statistics from the database ([configuration.md](configuration.md#usage-statistics-from-the-command-line)).

Outside `AUTH_MODE=proxy`, `AUTH_ADMINS`, `AUTH_ADMIN_ROLE` and `AUTH_DEFAULT_ROLE` change nothing: the service starts and logs a warning that names each one as ignored in that mode (a `.env` shared with a gated setup, for example). With `proxy`, an `AUTH_ADMINS` entry this gate can never match stops startup with a message that names it: an entry whose issuer this gate never signs anyone in with (another Entra tenant, for example), and a `google:` entry where nobody signs in with Google. An ALB that pins no issuer (`AUTH_ALB_ISSUER` unset, allowed outside production only) may sign people in with any identity provider, so it accepts any entry. A Cloudflare team name is matched in any case.

## Troubleshooting

`/v1/status` answers `401 signin_required` with the reason in the message (for example "token is for another Access application", "sign-in expired", "token was not signed by this load balancer"), and the service logs the same reason at warn level (never the token). `403 account_not_allowed`: signed in, but not in `AUTH_ALLOWED_DOMAINS` / `AUTH_ALLOWED_EMAILS` (for Google and IAP, by the `hd` claim). `503 auth_unavailable`: the vendor's key endpoint could not be reached and no key is cached yet. `403 cross_site`: a page on another site tried to post to the service. With `DATABASE_URL`, each person is also recorded on their first request (by the token's issuer and subject; the same email at Entra and at Google is two people) and checked on every request: `403 account_disabled` once an administrator turned the account off or erased it, whatever token it signs in with (an API key the person knows is a principal of its own, with its own row); `403 people_limit_reached` for a new person past `PEOPLE_MAX`.

## On your computer (`AUTH_MODE=local`)

No key. The service answers only when all of these hold:

- the `Host` is `localhost`, `127.x.y.z` or `::1` (a page on another site cannot reach it through DNS rebinding);
- the connection comes from a loopback or private-range address (10.x, 172.16-31.x, 192.168.x, link-local, IPv6 unique-local). A public address gets `403 not_local`. **This is a test of the address range, not of "this machine"**: see the next paragraph;
- it is not a state-changing request from another site's page (`Sec-Fetch-Site` / `Origin`); scripts and the CLI, which send neither, are fine.

It cannot be combined with `TRUST_PROXY` in any form (`true`, a hop count or a list of ranges) or non-localhost `CORS_ORIGINS`. Programs running as you on the same computer can use it, as they could read `.env` anyway.

**What keeps other machines out is where the port is published, not the peer test.** The check accepts any private address because a container does not see the real client: with Docker Desktop (macOS, Windows) every connection to a published port reaches the container through the VM's forwarder, from a private address such as `192.168.65.1` or `172.17.0.1`, whoever the client is; on Linux a connection from the host to `127.0.0.1:8080` arrives from the bridge gateway (`172.17.0.1` or the Compose network's gateway). From the container, those cannot be told apart from a laptop on `192.168.1.x`. On Linux, a connection from another machine to a port published on all interfaces (`docker run -p 8080:8080`, or Compose without the `127.0.0.1:` prefix) is forwarded by the kernel with the sender's own address kept, so a device on your network, which sends `Host: localhost` by hand (the Host check only stops browsers), is accepted with every scope and no key. We reasoned this from Docker's published networking behaviour and could not test it from other machines. So: **publish the port on `127.0.0.1` only** (`127.0.0.1:8080:8080`, as `docker-compose.yml` does), never `-p 8080:8080`; if the port must be reachable from other machines, use `AUTH_MODE=apikey` or `proxy`. The service logs one info line at startup whenever it is in local mode on a non-loopback address, which is every container, reminding you to check how the port is published; in Compose that line is expected and is the same on the safe and the unsafe setup, so it is the check that matters, not the line.

## On your home network (`AUTH_MODE=lan`)

No key and no sign-in, for a server on a home network that only household devices reach (for example a
Proxmox container at `http://10.0.0.43`). Set `LAN_HOSTS` to the addresses people open, as plain host names or
IPv4 addresses, comma separated: `LAN_HOSTS=10.0.0.43,backscatter.lan`. The service answers only when all of
these hold:

- the `Host` is one of `LAN_HOSTS` or a localhost name (a page on another site cannot reach it through DNS
  rebinding; anything else gets `421 host_not_allowed`, naming the addresses to use);
- the connection comes from a private address: loopback, 10.x, 172.16-31.x, 192.168.x, link-local or IPv6
  unique-local. A public address gets `403 not_lan`;
- it is not a state-changing request from another site's page (`Sec-Fetch-Site` / `Origin`); scripts and the
  CLI on the network, which send neither, are fine.

It cannot be combined with `TRUST_PROXY` in any form (`true`, a hop count or a list of ranges), and `CORS_ORIGINS` may only name localhost or `LAN_HOSTS`
(https in production). Rate limits count per device address: an IPv4 address as it is, an IPv6 address by its /64, so the devices of one IPv6 home network (which usually share one /64) share one bucket and one upload budget. **Anyone on the network can use it, including the
AI features on your provider account**: never publish its port to the internet, put it behind a tunnel, or run
it on a network guests share unless that is what you want.

## Keys (`AUTH_MODE=apikey`)

`API_KEYS=key1,key2:read+locate`, 16+ characters each (`openssl rand -hex 24`), compared as sha256 digests in constant time. The page asks for one and keeps it in memory only: until the page is reloaded or the tab closes. A key without a suffix gets `read`, `locate` and `ask`, never `admin`; only `key:...+admin` has it.

**Upgrade note:** in released version 2.3.2 and earlier, an entry that ended in `:admin` (or `:read+admin` and the like) was a key with every scope whose text included that suffix. It is now the key before the colon with the scopes it names: the full text no longer works as a key (401), and the shorter one is an admin key. Check `API_KEYS` for such an entry before upgrading; the startup log names the admin keys by key id.

**Keys from a mounted file.** `API_KEYS_FILE` names a file that holds the same list (comma separated, or one entry per line; a trailing newline is ignored). It is read at startup, only when `API_KEYS` is empty: when both are set, `API_KEYS` wins and the file is not opened. Startup fails with `API_KEYS_FILE is empty` or `API_KEYS_FILE cannot be read`; the message never contains the keys or the path.

**How the list is read** (the same rule for `API_KEYS` and `API_KEYS_FILE`; an environment variable can hold newlines too):

- Entries are separated by commas and/or line breaks. LF, CRLF and CR line endings all work. Each entry is trimmed.
- Blank lines and empty entries between commas are skipped.
- A line whose first non-space character is `#` is a comment and is skipped, so `#prod-key-do-not-remove` and `   # rotated 2026-10-01` are never keys. A `#` after a comma is not a comment: an entry that starts with `#` is refused at startup (`API_KEYS entry N starts with #`), so no key may start with `#`.
- What counts is the list after this, not the raw text. If `API_KEYS` or `API_KEYS_FILE` is set but holds no keys (only commas, blank lines or comments), startup fails with `API_KEYS holds no keys` or `API_KEYS_FILE holds no keys`, in `apikey` and `proxy` mode alike, and does not fall back to the other setting. The message names the setting, never its content. File keys get the same checks as the variable (length, whitespace, duplicates, scopes) and are never logged or shown in `/v1/status`, which reports only how many keys are configured. It applies to `AUTH_MODE=apikey` and `proxy`. This lets AWS Secrets Manager (or any secrets manager) deliver the list as a mounted file instead of an environment variable; see [eks.md](eks.md).
