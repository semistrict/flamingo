# Self-hosting Flamingo on `workerd`

Run Flamingo on your own machine with open-source **`workerd`**, the runtime Cloudflare Workers
run on. One node is enough for a team. Its SQLite Durable Objects (`OrgDO`, `UserDO`, `MemberDO`,
`DatabaseDO`), alarms and files live in one S3-compatible bucket, so there is no Postgres, Redis or
consensus cluster to operate, and a second node can be added for live failover.

## Quick start

You need Docker with Compose and `openssl`. From `deploy/workerd`:

```bash
./init.sh                       # writes .env with freshly generated secrets
docker compose up -d --build    # the first build takes a few minutes
```

Open <http://localhost:8787> and sign in. Then back up `.env` somewhere safe.

This starts:

| Service | Image | Role |
| :--- | :--- | :--- |
| `flamingo` | built from this repository | One `workerd` node running Flamingo's Worker and static assets |
| `s3` | `rustfs/rustfs` | S3-compatible object store holding Durable Objects, alarms and files |
| `s3-init` | same as `flamingo` | Creates the bucket once, then exits |
| `proxy` | `caddy` | The only published port: `127.0.0.1:8787` |

```bash
docker compose down       # stop, keeping data in Docker volumes
docker compose down -v    # stop and delete all data
```

### What is safe by default

- **No built-in secrets.** `compose.yaml` has none: Compose refuses to start until `.env` provides
  them, and each node refuses to start with a secret that is missing, shorter than 32 characters,
  or one this repository once published as a development default.
- **Loopback only.** Flamingo is published on `127.0.0.1`, not on your network. See
  [Reaching it from other machines](#reaching-it-from-other-machines).
- **The object store is not reachable** from the host, from the internet, or from the preview
  browser. It sits on a Docker network of its own with no route out.
- **No bootstrap endpoint.** `PLATFORM_ADMIN_SECRET` is unset, so `/_admin/bootstrap` (creating
  organizations without signing in) is off.
- **No waitlist.** `BOUNCER_WAITLIST=false`: your team signs in without waiting for approval.
- **No trusted apps.** `TRUSTED_ISSUERS` is unset: only Bouncer says who people are. Set it to let an app
  vouch for its own users ([Trusted Issuers](../../docs/auth-and-sessions.md#trusted-issuers)).

### Reaching it from other machines

Keep the loopback binding and put HTTPS in front of it, then set `PUBLIC_ORIGIN` in `.env` to the
origin people open and run `docker compose up -d`:

- **A tailnet or internal DNS name** (for example `tailscale serve --bg 8787`): set
  `PUBLIC_ORIGIN=https://<host>.<tailnet>.ts.net` and `BOUNCER_PRIVATE_APP=true`.
- **A public domain:** point your HTTPS reverse proxy at `127.0.0.1:8787` and set
  `PUBLIC_ORIGIN=https://flamingo.example.com`.

`FLAMINGO_BIND_ADDR=0.0.0.0` publishes plain HTTP on every interface. Use it only on a network you
trust, with `BOUNCER_INSECURE_HTTP=true`.

`PUBLIC_ORIGIN` and `BOUNCER_ORIGIN_SEED` together are the instance's identity to Bouncer: choose
the origin before your team starts using it.

### Short App URLs & Wildcard Org Subdomains (`SITE_SUBDOMAIN_BASE`)

By default, every hosted site is reachable at `/s/<org>/<app>/` (with permanent fallback at
`/sites/<orgId>/<databaseId>/`) — zero DNS or TLS setup required. To also serve clean
organization subdomains at `https://<org>.flamingo.example.com/<app>/`:

1. **Add a wildcard DNS record** pointing `*.flamingo.example.com` at your HTTPS reverse proxy
   (`A`/`AAAA` to your server's IP, or a `CNAME` to `flamingo.example.com`).
2. **Set `SITE_SUBDOMAIN_BASE` in `.env`** (alongside `PUBLIC_ORIGIN`) and restart with
   `docker compose up -d`:

   ```bash
   PUBLIC_ORIGIN=https://flamingo.example.com
   SITE_SUBDOMAIN_BASE=flamingo.example.com
   ```

   On HTTPS, Flamingo automatically sets the shared session cookie domain to `SITE_SUBDOMAIN_BASE`
   (or override with `SESSION_COOKIE_DOMAIN`), so signing in at `https://flamingo.example.com`
   carries across every `https://<org>.flamingo.example.com/<app>/` app. Use a domain you own (not
   `localhost`, an IP address, or a shared public suffix such as `workers.dev` or `ts.net`).
   Reserved infrastructure labels (`www`, `api`, `auth`, `admin`, etc.) are never routed as org
   subdomains.
3. **Terminate wildcard TLS in Caddy** using a DNS-01 challenge plugin (for example, Caddy built
   with [`github.com/caddy-dns/cloudflare`](https://github.com/caddy-dns/cloudflare)):

   ```caddyfile
   flamingo.example.com, *.flamingo.example.com {
   	tls {
   		dns cloudflare {env.CLOUDFLARE_API_TOKEN}
   	}
   	reverse_proxy 127.0.0.1:8787
   }
   ```

   Leave `SITE_SUBDOMAIN_BASE` unset if you do not configure wildcard DNS/TLS — Flamingo
   automatically falls back to `https://flamingo.example.com/s/<org>/<app>/` everywhere.

## Configuration

[`.env.example`](.env.example) documents every variable. `./init.sh` copies it to `.env` (readable
only by you, git-ignored) and fills in the secrets:

| Secret | Generated as | Protects |
| :--- | :--- | :--- |
| `SESSION_SECRET` | `openssl rand -hex 32` | Hosted-site sandbox tokens, outside-API OAuth state, and signed file URLs |
| `SECRETS_KEY` | `openssl rand -hex 32` | The master secret: wraps each database's data key (see [What is encrypted](#what-is-encrypted)) |
| `BOUNCER_ORIGIN_SEED` | `bqs_` + 32 random bytes in base64url | The ML-DSA-65 origin key: this instance's identity to Bouncer |
| `WORKERD_CLUSTER_KEY` | `openssl rand -hex 32` | Traffic between `workerd` nodes |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | random | The bundled object store |

`./init.sh` never overwrites an existing `.env`. `./init.sh --force` does, keeping the old file as
`.env.backup-<timestamp>`.

> **Never rotate or lose `SECRETS_KEY` or `BOUNCER_ORIGIN_SEED` on a deployment that holds data.**
> Files and credentials sealed under the old `SECRETS_KEY` become unreadable, and a new seed makes
> the instance a different app to Bouncer.

### What is encrypted

- **Files** (R2 assets, hosted page assets, site previews) are encrypted at rest, each under its own
  SSE-C key derived from its database's data key.
- **Credentials** (`$secret` values, outside-API OAuth tokens, `$identity` keys) are sealed with
  AES-256-GCM under that data key.
- Each database's data key is wrapped by a key derived from `SECRETS_KEY`.
- **Documents are stored in plain text.** SQLite documents, indexes, vectors, logs, change history
  and checkpoints have no application-level encryption. Protect them by encrypting the disks the
  object store and `/var/lib/flamingo` live on.

### Signing in

By default, instances authenticate against hosted Bouncer (`https://bouncer.semistrict.com`) as private apps:
no public tunnel and no Bouncer of your own is needed.

- Any origin other than `https://` on port 443 registers itself with Bouncer on first sign-in. For
  an internal `https://` hostname on port 443 that Bouncer cannot reach, set
  `BOUNCER_PRIVATE_APP=true`.
- A private app appears on Bouncer's consent screen as an "Unverified app" at your origin, and does
  not serve RFC 9728 protected-resource metadata for third-party MCP clients.

#### Running with your own OIDC provider (without Bouncer)

Set `SIGN_IN_PROVIDER=oidc` and your provider's `OIDC_*` variables in `.env` (no `BOUNCER_*`
variables or `BOUNCER_ORIGIN_SEED` needed):

```bash
SIGN_IN_PROVIDER=oidc
OIDC_NAME=Acme SSO
OIDC_ISSUER=https://idp.example.com
OIDC_CLIENT_ID=flamingo-web
OIDC_CLIENT_SECRET=...            # optional; omit for public PKCE clients
OIDC_ALLOWED_ORGS=org_123         # optional allowlist of provider org IDs
OIDC_MCP_CLIENT_IDS=*             # clients whose /mcp JWTs are accepted
OIDC_CLI_CLIENT_ID=flamingo-cli   # published as flamingo_client_id for `flamingo login`
OIDC_MCP_SCOPES="openid offline_access"
OIDC_CLAIMS='{"idToken":{"orgId":"ls_org_id","orgName":"ls_org_name"},"accessToken":{"orgId":"organization_id"}}'
```

If the issuer runs on a private address or uses a private CA, also set:

```bash
WORKERD_INTERNET_ALLOW=public,private
WORKERD_TRUSTED_CA_FILES=/etc/ssl/certs/custom-ca.pem
```

### Page previews

`site_preview` needs a headless browser, which is off by default. To use the bundled one, set both
in `.env` and run `docker compose up -d`:

```bash
COMPOSE_PROFILES=preview
BROWSER_CDP_URL=http://proxy:9224
```

The browser shares Caddy's network namespace and listens for DevTools connections on loopback only.
Flamingo reaches it through Caddy's internal `:9224`, which is never published, and the browser
cannot reach the object store. Each preview runs in an incognito context of its own.

Without a browser, the Console's home page shows the screenshots that people and agents submit for
their sites (`npx @semistrict/flamingo site set-preview preview.png`). With one, it renders an image
for sites that have no current screenshot.

To use a browser you run yourself, set `BROWSER_CDP_URL` to its DevTools endpoint instead
(`host.docker.internal` reaches the Docker host).

## Two nodes with live failover

`compose.cluster.yaml` adds a second node (`flamingo-2`) on the same bucket. Caddy balances across
both and stops routing to a node as soon as its `GET :7000/ready` turns `503`:

```bash
docker compose -f compose.yaml -f compose.cluster.yaml up -d --build
```

Stop a node and its Durable Objects move to the other one:

```bash
docker compose -f compose.yaml -f compose.cluster.yaml stop flamingo
docker compose -f compose.yaml -f compose.cluster.yaml logs -f flamingo-2
docker compose -f compose.yaml -f compose.cluster.yaml start flamingo
```

### Smoke test

`smoke-test.mjs` checks sign-in endpoints, records, files, live queries, checkpoints and failover
against the two-node cluster. It needs `/_admin/bootstrap`, which only `compose.smoke.yaml` turns
on. Never use that file for a real deployment. After `pnpm install` at the repository root:

```bash
echo "PLATFORM_ADMIN_SECRET=$(openssl rand -hex 32)" >> .env
docker compose -f compose.yaml -f compose.cluster.yaml -f compose.smoke.yaml up -d --build
node smoke-test.mjs
```

## Image versions

Every image is pinned to an exact version: the build's bases in [`Dockerfile`](Dockerfile)
(`WORKERD_IMAGE`, `NODE_IMAGE`, `RUNTIME_IMAGE`) and the services' images in
[`compose.yaml`](compose.yaml). To upgrade one, change its tag and run
`docker compose up -d --build`.

A tag can be moved by its publisher; a digest cannot. To pin by digest as well, look the digest up
and append it to the tag:

```bash
docker buildx imagetools inspect caddy:2.11.9-alpine --format '{{.Manifest.Digest}}'
# sha256:...
```

```yaml
image: caddy:2.11.9-alpine@sha256:<digest>
```

The same `name:tag@sha256:<digest>` form works for the `ARG` defaults in the `Dockerfile`. Look the
digest up again whenever you change the tag.

## Running without Compose

The image built from [`Dockerfile`](Dockerfile) runs on VMs, Kubernetes or any container platform:
**clustered** when `WORKERD_CLUSTER_BUCKET` is set, **standalone** otherwise (one node, with
`/var/lib/flamingo` as its only storage).

Pass it the variables from [`.env.example`](.env.example). Every node of a cluster runs the same
image with identical secrets. Besides those:

| Variable | Purpose |
| :--- | :--- |
| `WORKERD_CLUSTER_BUCKET` | `s3://<bucket>/<prefix>` or `gs://<bucket>/<prefix>` |
| `WORKERD_CLUSTER_KEY_FILE` | A file holding the cluster key, instead of `WORKERD_CLUSTER_KEY` |
| `AWS_ENDPOINT_URL`, `AWS_REGION` | The S3 endpoint. Credentials may also come from EKS Pod Identity, ECS, or `GOOGLE_APPLICATION_CREDENTIALS` for `gs://` |
| `FLAMINGO_CLUSTER_PORT`, `FLAMINGO_CLUSTER_ADDR` | Where a node listens for its peers (default `7000`, `0.0.0.0:7000`) |
| `FLAMINGO_CLUSTER_ADVERTISE` | The address peers reach a node at (default: the container's IP) |
| `PLATFORM_ADMIN_SECRET` | Turns on `/_admin/bootstrap`. Leave unset |

### Object store requirements

`workerd` probes the bucket at startup and refuses to run unless it enforces:

- Conditional create (`If-None-Match: *`) and conditional overwrite (`If-Match`)
- Immediate read-after-write and list-after-write consistency

AWS S3, Cloudflare R2 (`AWS_REGION=auto`), Google Cloud Storage (`gs://...`) and RustFS qualify.
Add a lifecycle rule that aborts incomplete multipart uploads (for example after 1 day).

### Networking, clocks and rolling deploys

- **Keep the cluster port private.** Traffic between nodes on port `7000` is authenticated with
  `WORKERD_CLUSTER_KEY` but not encrypted: keep it on a private network, never the internet.
- **Synchronize clocks.** `workerd` exits if a node's clock drifts by more than 2 seconds.
- **Drain before stopping.** Point the load balancer's readiness probe at `GET :7000/ready`. On
  `SIGTERM` it turns `503` at once, `workerd` waits `WORKERD_SHUTDOWN_DELAY_MS`, then hands off its
  Durable Objects within `WORKERD_CLUSTER_STOP_TIMEOUT_MS`. Give the orchestrator a longer grace
  period than the two combined.
- **Local disk is a cache.** In cluster mode the bucket is the source of truth, so a node and its
  `/var/lib/flamingo` can be replaced freely. Put it on fast local disk.

## Differences from Cloudflare Workers

- **Checkpoints:** `database_checkpoint` and `database_rollback` use a snapshot stored in the
  database itself (in plain text, like its documents) rather than Cloudflare's point-in-time
  recovery. The snapshot holds documents, references, rules, roles and credentials, not files: a
  rollback keeps the database's files and recounts which documents reference them. LiveQuery
  sockets close on rollback and reconnect.
- **Reconnects:** when a node restarts, the LiveQuery WebSockets it hosted close and reconnect
  through the load balancer.

## Upgrading from the earlier two-node `compose.yaml`

Earlier versions of `compose.yaml` started two nodes with secrets written in the file. Those values
are public, and nodes now refuse to start with them. Data created under them was never protected,
so start fresh:

```bash
./init.sh
docker compose -p workerd down -v --remove-orphans   # the old stack and its data
docker compose up -d --build
```

The first node is now the service `flamingo` (it was `flamingo-1`), and the Compose project is
named `flamingo` (it was `workerd`).
