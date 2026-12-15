# Running it on AWS EKS

The service runs as one pod behind an Application Load Balancer that the AWS Load Balancer Controller creates from an Ingress. The ALB signs people in with Microsoft Entra ID (or Google Workspace) before any request reaches the pod, and adds a signed `x-amzn-oidc-data` header. The pod runs `AUTH_MODE=proxy` with `AUTH_PROXY=alb` and checks that header: the ES256 signature, that it was signed by **this** ALB (`AUTH_ALB_ARN`), that it came from **your** identity provider (`AUTH_ALB_ISSUER`) through **your** listener rule's OIDC client (`AUTH_ALB_CLIENT_ID`, the `clientID` in `oidc.env`; `deploy.sh` sets both), and that it has not expired. No API key box, and the page shows who is signed in. Background on the checks: [auth.md](auth.md).

```
browser ──HTTPS──> ALB (sign-in: Entra ID) ──x-amzn-oidc-data──> pod (checks it) ──> Bedrock or Anthropic (optional)
```

Everything is in `deploy/eks/`: templates, four settings files you fill in (all gitignored), and `deploy.sh`. Traces are kept on a persistent volume, so a restart or a new version does not lose them ([Storage](#storage)).

## What you need first

- An EKS cluster with the **AWS Load Balancer Controller** installed (IngressClass `alb`), and subnets tagged for it (`kubernetes.io/role/elb=1` on public subnets for an internet-facing ALB).
- A **StorageClass** for one EBS volume: the EBS CSI driver add-on installed, and a class with `volumeBindingMode: WaitForFirstConsumer` ([Storage](#storage)). The templates assume one named `gp3`.
- Egress from the pods (a NAT gateway for private subnets) to: `public-keys.auth.elb.<region>.amazonaws.com` (the ALB's signing keys), and, if you turn the AI on, `bedrock-mantle.<region>.api.aws` or `api.anthropic.com`.
- An **ACM certificate** in the cluster's region for the name people will open (for example `backscatter.yourcompany.com`), and a DNS zone where you can point that name at the ALB.
- On your Mac: `aws` (signed in to the account), `kubectl` (pointed at the cluster), and Docker with `buildx`.

## 1. Register the app in Entra ID

In the Entra admin center:

1. **App registrations > New registration**. Name: Backscatter. Supported account types: **this organizational directory only** (single tenant). Redirect URI: platform **Web**, `https://backscatter.yourcompany.com/oauth2/idpresponse` (the ALB's fixed callback path on your name).
2. Note the **Application (client) ID** and the **Directory (tenant) ID** on the Overview page.
3. **Certificates & secrets > New client secret**. Copy the value now (it is shown once). Put its expiry date in your calendar: the ALB stops signing people in when it expires.
4. **API permissions**: Microsoft Graph delegated `openid`, `email`, `profile` (and the default `User.Read`). Grant admin consent.
5. **Enterprise applications > Backscatter > Properties**: **Assignment required = Yes**. Then **Users and groups**: add the group of people who should use it. This is the real access control: only assigned people can sign in.

Google Workspace instead: in Google Cloud, set the OAuth consent screen to **Internal**, create an OAuth client of type **Web application** with the same redirect URI, and use `IDP=google` with `GOOGLE_DOMAIN=yourcompany.com` below. The service then also requires the signed `hd` claim to be your Workspace domain.

Both on one ALB is possible with two hostnames (one rule each); `AUTH_ALB_ISSUER` takes both issuers and `AUTH_ALB_CLIENT_ID` takes both client IDs, comma separated. `deploy.sh` renders one rule and writes the one `clientID` from `oidc.env`, so you add the second yourself. Start with one.

## 2. Fill in the settings

```sh
cd deploy/eks
cp site.env.example site.env          # region, account, hostname, certificate ARN, IDP=entra, ENTRA_TENANT_ID, trace volume, NetworkPolicy switch
cp config.env.example config.env      # service settings: AUTH_ALLOWED_DOMAINS, units, trace limits, AI on/off, the second opinion
cp secrets.env.example secrets.env    # BEDROCK_API_KEY or ANTHROPIC_API_KEY, optional API_KEYS
cp oidc.env.example oidc.env          # clientID and clientSecret from step 1
chmod 600 secrets.env oidc.env
```

No comments after values in these files (Kubernetes reads them literally). `config.env` cannot set sign-in or the trace directory: the Deployment pins `AUTH_MODE=proxy`, `AUTH_PROXY=alb`, `TRUST_PROXY=1` (one proxy, the ALB: the client address is the `X-Forwarded-For` entry the ALB added), `ENVIRONMENT=production` and `PERSIST_DIR=/data/traces`, and `deploy.sh` supplies the ALB ARN, issuer and client ID (it refuses a `config.env` or a `secrets.env` that sets any of them, or the test-only switches: `secrets.env` is read last, so a name there would win over the gate's values).

## 3. Build and push the image

```sh
./deploy.sh image
```

Creates the ECR repository `backscatter-api` the first time (immutable tags, scan on push; a repository that already exists keeps its own settings, so check them), then builds for `PLATFORM` (default `linux/amd64`; `linux/arm64` for Graviton nodes) and pushes `<account>.dkr.ecr.<region>.amazonaws.com/backscatter-api:<version from package.json>` (set `IMAGE_TAG` in `site.env` to override). In a repository `deploy.sh` created, tags are immutable, so bump the version or set a new `IMAGE_TAG` for every build.

## 4. Create the ALB, then point the service at it

The service must know the ALB's ARN, which exists only once the ALB does. So the first apply creates everything with the pod scaled to 0:

```sh
./deploy.sh apply                               # namespace, secrets, config, Service, Ingress (0 replicas)
kubectl -n backscatter get ingress backscatter  # wait for ADDRESS (a few minutes)
```

Point your DNS name at that address (Route 53 alias, or a CNAME). Then:

```sh
./deploy.sh arn       # finds the ALB by LB_NAME, writes ALB_ARN to site.env
./deploy.sh apply     # now with 1 replica
kubectl -n backscatter rollout status deploy/backscatter-api
```

## 5. Check it

```sh
./deploy.sh check
```

- A signed-out request to `https://<name>/v1/status` must get a 302 to the sign-in page (the ALB is gating).
- A request straight to the pod (through `kubectl port-forward`) with a forged `x-amzn-oidc-data` must get `signin_required` (the service does not trust the header by itself).

Then open `https://<name>` in a browser: Entra sign-in, then the page with your account in the top right. `kubectl -n backscatter logs deploy/backscatter-api` shows `gate sign-in rejected` with the reason whenever a token is refused.

## Updating

Change the code, commit, `./deploy.sh image`, then `./deploy.sh apply`. Changing `config.env`, `secrets.env` or `oidc.env` and running `./deploy.sh apply` rolls the pod too (the generated names change with the content). `./deploy.sh render` writes `.build/` without applying, to read or diff.

### Upgrading a deployment that has no trace volume

Older templates kept traces in memory only. On the first `./deploy.sh apply` of this version:

- **Traces in the running pod are lost once.** They were never written anywhere, so nothing can be carried over. People upload again. From then on a restart, a rollout or an out-of-memory kill keeps them, with their labels and hand-added events, until `TRACE_TTL_MIN`.
- The apply creates the volume claim `backscatter-data` and changes the Deployment strategy from `RollingUpdate` to `Recreate`. The old pod stops first (its 30 s `preStop` delay, then up to 240 s for running requests, see [Shutdown](#shutdown)), the volume attaches, the new pod starts. Expect the ALB to answer 503 for that time, and again on every rollout from now on.
- The apply also raises the pod's memory request to 1 GiB and limit to 2.5 GiB ([Memory budget](#memory-budget)), and its CPU request to 1 and limit to 3 cores ([CPU](#cpu)). Check the nodes have room: `kubectl -n backscatter describe pod -l app.kubernetes.io/name=backscatter-api` shows `FailedScheduling` if not. `TRACE_MAX_MB` in your `config.env` is yours to change: lower an old `384` to `256`, or the budget no longer fits.
- A `site.env` that predates this version has no `STORAGE_CLASS`, `STORAGE_SIZE`, `NETWORK_POLICY` or `ALB_CIDRS`: `deploy.sh` then uses `gp3`, `10Gi`, `false` and none. Check that the class `gp3` exists (`kubectl get storageclass`) before you apply; otherwise the claim stays Pending and so does the pod.
- If the apply stops with an error that `rollingUpdate` is not allowed with `Recreate`, remove it once and apply again: `kubectl -n backscatter patch deploy backscatter-api --type=json -p '[{"op":"remove","path":"/spec/strategy/rollingUpdate"}]'`. (Not seen on a cluster from here; client-side apply normally removes the field itself.)

**Rolling back.** `kubectl -n backscatter rollout undo deploy/backscatter-api` goes back to the previous pod template (the old image: memory only, no volume mount). It does not touch the claim, and it keeps the `Recreate` strategy (a rollout undo restores the pod template only). The volume and every trace on it stay in the cluster, unused and unswept, because only the new version expires old files. If you are not coming back to this version, delete them: `kubectl -n backscatter delete pvc backscatter-data` (the volume goes with it when the class's reclaim policy is `Delete`, the default of classes made as in [Storage](#storage)). To go back by templates instead, check out the older commit and run `./deploy.sh apply`; `apply` does not prune the claim either.

## MCP clients

They cannot sign in through a browser. `OPEN_MCP=true` in `site.env` adds `/mcp` to a second Ingress on the same ALB, evaluated first, that lets it through without the ALB sign-in. The service still checks an API key itself (`API_KEYS` in `secrets.env`). Leave it off until you use it.

That second Ingress always carries `/.well-known/security.txt` (RFC 9116, an exact path): the security contact must be readable without signing in. It is fixed text with no data. The Deployment sets `PUBLIC_URL=https://<PUBLIC_HOST>` for its Canonical line, and `./deploy.sh check` confirms a signed-out request gets 200.

## Limits and hardening

- **One replica.** The store, the rate limits and the ask slots are per process, and the volume can be mounted by one pod at a time, so a second replica would neither see the first one's traces nor be allowed to start. A restart or a new version keeps the traces on the volume, but there is a gap while the one pod is replaced (`Recreate`). Running several replicas needs a shared trace store; that is the next piece of work if you need it.
- **ALB idle timeout.** The ingress sets it to 240 s (`idle_timeout.timeout_seconds` in `load-balancer-attributes`). The ALB default of 60 s would cut an ask (up to `AGENT_DEADLINE_MS`, 90 s, after an upload and its analysis) while the service waits for the model. Keep it above the service's `CONNECTION_TIMEOUT_MS` (210 s by default); if you raise `AGENT_DEADLINE_MS` or the analysis settings, raise both, and the shutdown times in [Shutdown](#shutdown).
- **Sign-out**: there is no sign-out button yet. The ALB session lasts `SESSION_HOURS` (default 12); removing someone from the Entra group stops their next sign-in.
- **Reaching the pod.** From outside the cluster only the ALB does (the controller opens the pod port to the ALB's security group). Other pods in the cluster can still reach it over the cluster network unless you turn on the NetworkPolicy ([Reaching the pod](#reaching-the-pod-networkpolicy)). Either way nothing can forge the signed header: the ARN check rejects tokens from any other load balancer, and requests without it get `signin_required`. What such a peer can set is `X-Forwarded-For` (the Deployment trusts one proxy hop), so the address that the per-address limits and the audit records use can be faked from inside the cluster or the VPC; the NetworkPolicy closes that too.
- **Secrets**: `secrets.env` and `oidc.env` become Kubernetes Secrets. For production, keep them in AWS Secrets Manager and sync them with the External Secrets Operator or the Secrets Store CSI driver instead of files on your Mac; the names the pod reads stay the same (for each of the secrets below, either the environment variable or a file in `backscatter-files` named by its `_FILE` twin in `config.env`, e.g. `ANTHROPIC_API_KEY_FILE=/run/secrets/<name>`; the variable wins when both are set). The pairs: `API_KEYS` / `API_KEYS_FILE`, `BEDROCK_API_KEY` / `BEDROCK_API_KEY_FILE`, `ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY_FILE` (see [models.md](models.md#anthropic-api)). So AWS Secrets Manager can deliver any of them as an env var (into `backscatter-secrets`) or as a mounted file (into `backscatter-files`, which you can also create by hand: `kubectl -n backscatter create secret generic backscatter-files --from-file=anthropic-key=/path/to/key`).
- **Pod**: non-root (uid 10001, the same user the image runs as; the image has no `npm`), read-only root filesystem (the only writable places are the trace volume at `/data` and a 64 MiB in-memory `/tmp`), no capabilities, no privilege escalation, `RuntimeDefault` seccomp, no service account token, and the namespace enforces the `restricted` Pod Security Standard, which allows a volume claim.
- **Optional**: AWS WAF on the ALB (`alb.ingress.kubernetes.io/wafv2-acl-arn`), ALB access logs to S3 (`load-balancer-attributes`), and `SCHEME=internal` if it should only be reachable over VPN (the ALB then needs a NAT gateway to reach the sign-in endpoints).
- Claims the ALB passes are capped at 11 KB by AWS (it returns 500 over that); Entra's user info is well under it.

## Storage

Traces, labels and hand-added events are written to a PersistentVolumeClaim (`backscatter-data`, `templates/pvc.yaml`), mounted at `/data`, with `PERSIST_DIR=/data/traces`. Each trace is two files under `/data/traces/<account>/` (the `.sor` and a small metadata file with the labels and hand-added events), each written under a temporary name and renamed into place.

What the templates assume, all in `site.env`:

| Setting | Default | Meaning |
|---|---|---|
| `STORAGE_CLASS` | `gp3` | A class backed by the EBS CSI driver with `volumeBindingMode: WaitForFirstConsumer`. Set it empty to use the cluster's default class. |
| `STORAGE_SIZE` | `10Gi` | `Mi`, `Gi` or `Ti`. |

EKS does not create a `gp3` class for you. If you have none, create it once (cluster-wide, not applied by `deploy.sh`):

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: gp3
provisioner: ebs.csi.aws.com
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
parameters:
  type: gp3
  fsType: ext4
  encrypted: "true"
```

Things to know:

- **Size.** 10 GiB holds about 5,000 traces of 2 MB. The service limits traces per signed-in account (`TRACE_MAX_PER_KEY`, 200 by default), not bytes on the volume, and one trace is at most `MAX_UPLOAD_MB` (20): the theoretical worst case is 200 x 20 MB = 4 GB for each account. Traces expire after `TRACE_TTL_MIN` and are swept every minute. There is no disk-full check: when the volume fills, uploads fail with a server error. Watch the volume's free space and grow `STORAGE_SIZE` (the class must allow expansion; a size can only grow). With a database (`DATABASE_URL`) the volume holds the files under `BLOB_DIR` for `TRACE_RETENTION_DAYS` (365) instead: one person or key keeps at most `TRACE_BYTES_PER_PERSON` (2 GiB) of files, so 10 GiB holds five people at that limit, and a full volume answers uploads with `507 storage_full`. Size it for your people and their files, not for the limit.
- **One zone.** An EBS volume lives in one availability zone, so the pod can only run on a node in that zone. `WaitForFirstConsumer` picks the zone of the first node the pod lands on. If that zone has no nodes later, the pod stays `Pending` with a volume node-affinity conflict.
- **One pod.** The claim is `ReadWriteOnce` and the Deployment uses `Recreate`, so the old pod is gone before the new one mounts it. Detaching and attaching the volume adds some seconds to every rollout.
- **Permissions.** The image runs as uid/gid 10001 and the store creates `<account>/` directories as 0700 and files as 0600 (`src/store.ts`), so all it needs is a directory that uid 10001 can create things in. A new EBS volume is owned by root, so the pod sets `fsGroup: 10001` (with `fsGroupChangePolicy: OnRootMismatch`, so a restart does not re-own every trace file): the volume's top directory becomes group 10001 and group-writable. The service uses the subdirectory `/data/traces`, so the filesystem's `lost+found` is not in its way. This relies on the CSI driver honoring `fsGroup`, which the EBS driver does; EFS or other drivers may need their own settings (not checked here).
- **What survives.** The traces survive a pod restart, a rollout and the loss of the node, as long as the pod can run again on a node in the volume's zone. They do not survive the loss of that zone (the pod stays `Pending` until the zone has a node again, and the volume is gone if the zone is). They are also deleted with the claim: a claim whose class has the default reclaim policy, `Delete`, takes its EBS volume with it when the claim or the namespace is deleted. The sample class above sets no `reclaimPolicy`, so it is `Delete`, and the templates do not set one either (`kubectl apply` and a rollout never delete the claim).
- **Not a backup.** One volume in one zone, holding data that expires in hours. If you need the files to outlast the claim, that is your choice to make: a class with `reclaimPolicy: Retain` keeps the volume after the claim is deleted, and EBS volume snapshots copy it elsewhere. The templates set neither.
- **The class of an existing claim cannot change.** Delete the claim (you lose the traces) and apply again.

## A database

With `DATABASE_URL` (or `DATABASE_URL_FILE`) set, the service keeps people, keys and traces in PostgreSQL and the trace files under `BLOB_DIR` ([configuration.md](configuration.md), the `DATABASE_URL` row). The templates here do not set it up yet: they mount no database secret and run no migration job. To switch it on you add a secret mounted as a file and `DATABASE_URL_FILE` pointing at it, set `BLOB_DIR` to a folder on the volume, take out `TRACE_TTL_MIN` and `TRACE_MAX_PER_KEY` (refused with a database), and run `bsx db migrate` as a Kubernetes Job with the migration role before each rollout that adds a migration (`DB_MIGRATE=check`, the default, refuses to start while one is pending). Give that Job an `activeDeadlineSeconds` (for example `3900`, a little over the hour one migration statement may run): the migration connection has no client-side timer, so a Job whose database stops answering without closing the connection would otherwise wait for ever. Keep one replica: `BLOB_DIR` is on the pod's `ReadWriteOnce` volume. On RDS:

- **TLS.** `DB_SSL` defaults to `verify-full` for any host off the pod, and production refuses anything weaker unless `DB_ALLOW_INSECURE_TLS=true`. RDS certificates are signed by the RDS certificate authorities, which are not in Node's list, so mount the RDS certificate bundle for your region (from the RDS documentation, "Using SSL/TLS to encrypt a connection to a DB instance") and set `DB_SSL_CA_FILE` to it; without it every connection fails the certificate check.
- **`DATABASE_URL`** comes from a mounted secret (`DATABASE_URL_FILE`), with no `?...` parameters: the `DB_*` settings carry the timeouts and TLS.
- **Two roles**: the service's, with table rights only, and a migration role that owns the schema (`docs/configuration.md`, Database roles).

## Shutdown

A stopping pod must keep answering the requests it has while the load balancer stops sending it new ones. The Deployment does this with a `preStop` delay and a grace period built from the longest request:

| Step | Seconds | Source |
|---|---|---|
| `preStop` `sleep`: the target is deregistered and the ALB stops routing here, while the pod keeps serving | 30 | `lifecycle.preStop` in `deployment.yaml` |
| `SHUTDOWN_DEADLINE_MS`: running requests may finish this long, then open asks and reviews are aborted | 200 | `src/config.ts`: the longest request (AI deadline 90 s + analysis queue and time 90 s, `ANALYZE_TIMEOUT_MS` 10 s x (queue 16 / workers 2 + 1) = 180 s) + 20 s |
| Slack: answer the aborted requests, close the pool, exit (about 8 s), the rest spare | 40 | |
| `terminationGracePeriodSeconds` | **270** | the sum, counted from the start of `preStop` |

After `preStop` the service gets SIGTERM (240 s before the kubelet's kill), stops accepting connections, closes idle ones and lets running requests finish. Its own deadline, `SHUTDOWN_DEADLINE_MS` (default 200 s = the 180 s longest request + 20 s), ends what is still running: open asks and reviews are aborted and answered `503 shutting_down`, the worker pool is closed and the process exits by about 208 s, 30 s or more before the kill ([operations.md](operations.md#stopping)). The ingresses keep the ALB's side consistent: idle timeout 240 s (above the 210 s) and `deregistration_delay.timeout_seconds=240` (it was 30, which would have let the ALB cut a running request 30 s after the target was deregistered). If you raise `AGENT_DEADLINE_MS`, `REVIEW_DEADLINE_MS`, `ANALYZE_*` or `CONNECTION_TIMEOUT_MS`, recompute (and raise `SHUTDOWN_DEADLINE_MS` to the new longest request plus 20 s): grace = 30 + the new connection timeout + 30, and keep the ALB idle timeout and the deregistration delay above the longest request.

Not covered: an upload still arriving at shutdown (`REQUEST_TIMEOUT_MS` allows up to 300 s for the whole body) can be cut, and the client sends it again. A rollout has a gap with no pod (`Recreate`). The readiness probe is `/healthz?ready=1` (`503` while the service starts, from `SIGTERM` on, and while a configured database cannot be reached) and the liveness probe the plain `/healthz`, so a database outage takes the pod out of the load balancer without restarting it; with one replica that means the ALB answers its own `503` until the database is back. The ALB's own health check (`healthcheck-path` in the ingresses) stays on `/healthz`: the load balancer controller registers only ready pods, so readiness already decides where the ALB sends requests.

## Memory budget

The pod has a 2.5 GiB (2560 MB) limit and a 1 GiB request. The worst case adds up like this (the analysis workers' heap caps are fixed in `src/tools/analyze-pool.ts`: 512 MB old generation and 64 MB young generation each, two workers by default):

| Part | MB | Source |
|---|---|---|
| Trace store in memory | 256 | `TRACE_MAX_MB` in `config.env` |
| 2 analysis workers x (512 + 64) | 1152 | `ANALYZE_WORKERS=2`, `analyze-pool.ts` |
| 2 measure workers x (64 + 16 heap, 32 sample cache, 4 for one trace's samples on their way in, 69 for the working arrays of the one tool it runs) | 370 | as many as `ANALYZE_WORKERS`, `MEASURE_WORKER_HEAP` in `measure-pool.ts`, `MEASURE_CACHE` in `measure-job.ts`; the 69 is measured (below) |
| Request bodies being received: `BODY_IN_FLIGHT` (8) x `MAX_UPLOAD_MB` (20) | 160 | checked from `Content-Length` before a body is read, on every route (`src/http/app.ts`, `BodyBudget`); beyond it `503 uploads_busy`. Bodies of at most 64 KB pass a spent total but count against their key: each key holds at most `BODY_IN_FLIGHT_PER_KEY` (2) x 20 = 40 MB of bodies on every route together, so small bodies add at most 40 MB per key sending them (a few MB in practice: the rate limit's 60 requests of 64 KB are under 4 MB), and a counted body that sends nothing, or less than `BODY_MIN_KB_PER_S` (16 KB a second) on average, over the last `BODY_STALL_MS` (30 s) is dropped |
| Main process: heap, response buffers, the page, a body while it is parsed, and the analysis objects that the store's byte count leaves out | 256 | an allowance, not measured |
| **Counted total** | **2194** | |
| Limit | 2560 | `resources.limits.memory` |
| Left for memory outside the V8 heaps (native code, thread stacks, the analysis workers' sample arrays, buffers) | 366 | |

The old numbers did not fit: the 1 GiB limit was already below a 384 MB store plus two 576 MB workers (1536 MB) before counting the main process at all, and the 2 GiB limit that followed counted the measure workers' heaps and caches but not their working arrays. Those arrays (typed arrays, outside the V8 heap caps) were measured in a measure worker with the production heap caps and a full sample cache, on 1,048,576-sample traces (the most the parser accepts) at 0.5 m, 0.05 m and 6.6 mm spacing: a section over the whole trace allocates at most 68.5 MB while it runs, an event 35.5 MB, every other tool under 2 MB; with one tool per job a worker runs one at a time, so 69 MB is its row. Its V8 heap stayed under 11 MB in use. The main process allowance and the margin are still estimates, and the analysis workers' sample arrays (outside their heap caps) are in the margin, not measured. A cable batch is worked out in an analysis worker, with a copy of its fibers' analyses (inside the worker's heap cap) and samples (outside it) for the batch's time; the samples are at most what the store holds, 256 MB, and that copy too is in the margin, not counted. The 2.5 GiB limit keeps `TRACE_MAX_MB` at 256 rather than lowering it: lowering it costs only speed, raising the limit costs node memory, and 366 MB of margin is honest where 14 MB (2034 of 2048) was not. The bodies row is new: before it, nothing bounded the bodies held at once, and 70 stalled 19 MB uploads from one read-only key took the process from 156 MB to 1414 MB (measured with the test doubles); with the budget the same probe holds two (one key's share) and the rest get `429` before their bodies are read: 125 MB to 237 MB. If you raise `BODY_IN_FLIGHT` or `MAX_UPLOAD_MB`, raise the limit by their product. If you raise `ANALYZE_WORKERS`, add 576 MB plus 185 MB per worker (an analysis worker and a measure worker) to the table and to the limit, and a core to the CPU limit; if you raise `TRACE_MAX_MB`, raise the limit by the same amount. Lowering `TRACE_MAX_MB` costs only speed: a trace evicted from memory is read back from the volume and analyzed again in an analysis worker when someone opens it (it used to be the main process: a crafted file could hold every other request for seconds on each read).

## CPU

The pod's CPU limit is 3 cores and its request 1. Five threads can compute at once: the main thread, 2 analysis workers and 2 measure workers. `ANALYZE_WORKERS + 1` cores ([operations.md](operations.md#sizing)) lets either pool run with the main thread untouched; with both pools busy the five share three cores, a heavy measurement tool takes about 2.4 s instead of 1.45 s (under its 7 s timeout) and an analysis about 1.7 times as long. The liveness and readiness probes (`GET /healthz`, 3 s timeout) do almost no work on the main thread, which the workers never hold: during a burst of 8 uploads and 6 eight-tool measurements from four keys, `/healthz` answered in 0.6 ms median and 3.8 ms at most over 345 probes (measured in process on a laptop, not under a CPU limit; under a 3-core limit expect the scheduler's throttling to add up to a period, about 100 ms, still far from 3 s). The old 1-core limit made five threads share one core. If you raise `ANALYZE_WORKERS`, raise the limit with it.

## Reaching the pod (NetworkPolicy)

Off by default. From outside the cluster only the ALB reaches the pod, but another workload in the cluster or VPC can connect to port 8080 directly and skip the sign-in. The service still refuses anything without a valid signed token, so this is a second wall. To turn it on, in `site.env`:

```sh
NETWORK_POLICY=true
ALB_CIDRS=10.0.10.0/28,10.0.11.0/28    # the subnets the ALB runs in (example values)
```

`./deploy.sh apply` then also applies `templates/networkpolicy.yaml`: ingress to the pod on TCP 8080 only from those CIDRs. Requirements and limits:

- **The cluster's network plugin must enforce NetworkPolicy.** Amazon VPC CNI does only when network policy support is switched on in the add-on (a recent version), Calico and Cilium do. On a cluster that does not, the object is accepted and has no effect, with no warning. Test it after turning it on: a `curl` to the pod IP on port 8080 from another pod should hang.
- **The CIDRs are the ALB's subnets**, not the ALB's addresses (those change). The policy is only as narrow as those subnets: any pod or node in them is allowed too. Give the ALB its own small subnets (the `alb.ingress.kubernetes.io/subnets` annotation on the ingress, or subnet tags) instead of the subnets the nodes and pods use.
- Ingress only: the pod's outgoing connections (Bedrock, Anthropic, the ALB's signing keys) are not restricted.
- Kubelet health probes come from the node. VPC CNI, Calico and Cilium allow that by default (not checked from here). If your plugin does not, the pod never becomes ready: add the node subnets to `ALB_CIDRS` or fix the plugin.
- `./deploy.sh check` uses `kubectl port-forward`, which does not go through the pod network and is not affected.
