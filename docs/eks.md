# Running it on AWS EKS

The service runs as one pod behind an Application Load Balancer that the AWS Load Balancer Controller creates from an Ingress. The ALB signs people in with Microsoft Entra ID (or Google Workspace) before any request reaches the pod, and adds a signed `x-amzn-oidc-data` header. The pod runs `AUTH_MODE=proxy` with `AUTH_PROXY=alb` and checks that header: the ES256 signature, that it was signed by **this** ALB (`AUTH_ALB_ARN`), that it came from **your** identity provider (`AUTH_ALB_ISSUER`), and that it has not expired. No API key box, and the page shows who is signed in. Background on the checks: [auth.md](auth.md).

```
browser ──HTTPS──> ALB (sign-in: Entra ID) ──x-amzn-oidc-data──> pod (checks it) ──> Bedrock or Anthropic (optional)
```

Everything is in `deploy/eks/`: templates, four settings files you fill in (all gitignored), and `deploy.sh`.

## What you need first

- An EKS cluster with the **AWS Load Balancer Controller** installed (IngressClass `alb`), and subnets tagged for it (`kubernetes.io/role/elb=1` on public subnets for an internet-facing ALB).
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

Both on one ALB is possible with two hostnames (one rule each); `AUTH_ALB_ISSUER` takes both issuers. Start with one.

## 2. Fill in the settings

```sh
cd deploy/eks
cp site.env.example site.env          # region, account, hostname, certificate ARN, IDP=entra, ENTRA_TENANT_ID
cp config.env.example config.env      # service settings: AUTH_ALLOWED_DOMAINS, units, trace limits, AI on/off, the second opinion
cp secrets.env.example secrets.env    # BEDROCK_API_KEY or ANTHROPIC_API_KEY, optional API_KEYS
cp oidc.env.example oidc.env          # clientID and clientSecret from step 1
chmod 600 secrets.env oidc.env
```

No comments after values in these files (Kubernetes reads them literally). `config.env` cannot set sign-in: the Deployment pins `AUTH_MODE=proxy`, `AUTH_PROXY=alb`, `TRUST_PROXY=1` (one proxy, the ALB: the client address is the `X-Forwarded-For` entry the ALB added) and `ENVIRONMENT=production`, and `deploy.sh` supplies the ALB ARN and issuer.

## 3. Build and push the image

```sh
./deploy.sh image
```

Creates the ECR repository `backscatter-api` the first time (immutable tags, scan on push), then builds for `PLATFORM` (default `linux/amd64`; `linux/arm64` for Graviton nodes) and pushes `<account>.dkr.ecr.<region>.amazonaws.com/backscatter-api:<version from package.json>` (set `IMAGE_TAG` in `site.env` to override). Tags are immutable, so bump the version or set a new `IMAGE_TAG` for every build.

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

## MCP clients

They cannot sign in through a browser. `OPEN_MCP=true` in `site.env` adds `/mcp` to a second Ingress on the same ALB, evaluated first, that lets it through without the ALB sign-in. The service still checks an API key itself (`API_KEYS` in `secrets.env`). Leave it off until you use it.

That second Ingress always carries `/.well-known/security.txt` (RFC 9116, an exact path): the security contact must be readable without signing in. It is fixed text with no data. The Deployment sets `PUBLIC_URL=https://<PUBLIC_HOST>` for its Canonical line, and `./deploy.sh check` confirms a signed-out request gets 200.

## Limits and hardening

- **One replica.** Analyzed traces live in the pod's memory, so a second replica would not see traces uploaded to the first. A restart or a new version drops traces in flight (people upload again). Running several replicas needs a shared trace store; that is the next piece of work if you need it.
- **ALB idle timeout.** The ingress sets it to 240 s (`idle_timeout.timeout_seconds` in `load-balancer-attributes`). The ALB default of 60 s would cut an ask (up to `AGENT_DEADLINE_MS`, 90 s, after an upload and its analysis) while the service waits for the model. Keep it above the service's `CONNECTION_TIMEOUT_MS` (210 s by default); if you raise `AGENT_DEADLINE_MS` or the analysis settings, raise both.
- **Sign-out**: there is no sign-out button yet. The ALB session lasts `SESSION_HOURS` (default 12); removing someone from the Entra group stops their next sign-in.
- **Reaching the pod.** From outside the cluster only the ALB does (the controller opens the pod port to the ALB's security group). Other pods in the cluster can still reach it over the cluster network; a NetworkPolicy closes that if your CNI enforces one. Either way nothing can forge the signed header: the ARN check rejects tokens from any other load balancer, and requests without it get `signin_required`.
- **Secrets**: `secrets.env` and `oidc.env` become Kubernetes Secrets. For production, keep them in AWS Secrets Manager and sync them with the External Secrets Operator or the Secrets Store CSI driver instead of files on your Mac; the names the pod reads stay the same (for each of the secrets below, either the environment variable or a file in `backscatter-files` named by its `_FILE` twin in `config.env`, e.g. `ANTHROPIC_API_KEY_FILE=/run/secrets/<name>`; the variable wins when both are set). The pairs: `API_KEYS` / `API_KEYS_FILE`, `BEDROCK_API_KEY` / `BEDROCK_API_KEY_FILE`, `ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY_FILE` (see [models.md](models.md#anthropic-api)). So AWS Secrets Manager can deliver any of them as an env var (into `backscatter-secrets`) or as a mounted file (into `backscatter-files`, which you can also create by hand: `kubectl -n backscatter create secret generic backscatter-files --from-file=anthropic-key=/path/to/key`).
- **Pod**: non-root (uid 10001, the same user the image runs as; the image has no `npm`), read-only root filesystem, no capabilities, no privilege escalation, `RuntimeDefault` seccomp, no service account token, and the namespace enforces the `restricted` Pod Security Standard.
- **Optional**: AWS WAF on the ALB (`alb.ingress.kubernetes.io/wafv2-acl-arn`), ALB access logs to S3 (`load-balancer-attributes`), and `SCHEME=internal` if it should only be reachable over VPN (the ALB then needs a NAT gateway to reach the sign-in endpoints).
- Claims the ALB passes are capped at 11 KB by AWS (it returns 500 over that); Entra's user info is well under it.
