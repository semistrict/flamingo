# Self-Hosting Flamingo on Clustered `workerd`

Run Flamingo off Cloudflare using open-source **`workerd`** in bucket-backed cluster mode: multiple `workerd` nodes share a single S3-compatible (or GCS) bucket for SQLite Durable Objects (`OrgDO`, `UserDO`, `MemberDO`, `DatabaseDO`), Alarms, and R2 (`ASSETS_BUCKET`). No Postgres, Redis, or external consensus cluster is required.

## Local 2-Node Cluster (Docker Compose)

From the repository root:

```bash
docker compose -f deploy/workerd/compose.yaml up -d --build
```

This starts:
- **`s3`** (`rustfs/rustfs`): local S3-compatible object store supporting conditional writes (`If-None-Match` / `If-Match`)
- **`s3-init`**: creates the `flamingo-cluster` bucket once
- **`flamingo-1` & `flamingo-2`**: two clustered `workerd` nodes running Flamingo's built Worker bundle + static assets, sharing `s3://flamingo-cluster/flamingo`
- **`proxy`** (`caddy:2-alpine`): load balancer on `http://localhost:8787` polling each node's `GET :7000/ready` readiness endpoint and proxying HTTP + WebSockets

Open `http://localhost:8787` in a browser, or verify the cluster end-to-end (including live node failover) with:

```bash
node deploy/workerd/smoke-test.mjs
```

### Stopping / resetting

```bash
# Stop the cluster (keeps data in Docker volumes)
docker compose -f deploy/workerd/compose.yaml down

# Stop and wipe all local S3 + DO data
docker compose -f deploy/workerd/compose.yaml down -v
```

### Testing live failover manually

```bash
# Stop node 1 cleanly (SIGTERM triggers DO handoff to node 2)
docker compose -f deploy/workerd/compose.yaml stop flamingo-1

# Watch node 2 recover Durable Objects from S3
docker compose -f deploy/workerd/compose.yaml logs -f flamingo-2

# Bring node 1 back up
docker compose -f deploy/workerd/compose.yaml start flamingo-1
```

---

## Deploying to Production (VMs / Kubernetes / Fly)

The same `deploy/workerd/Dockerfile` runs either **clustered** (when `WORKERD_CLUSTER_BUCKET` is set) or **standalone** (single node with `--data-dir` local disk persistence when `WORKERD_CLUSTER_BUCKET` is unset).

### 1. Required secrets & environment variables

Every node in a cluster **must** run the same image and share identical secrets:

| Variable | Purpose |
| :--- | :--- |
| `PUBLIC_ORIGIN` | Public HTTPS origin (e.g. `https://flamingo.example.com`) |
| `SESSION_SECRET` | 32+ byte random hex (`openssl rand -hex 32`) for Worker-signed asset URLs & sealed tokens |
| `SECRETS_KEY` | 32+ byte random hex (`openssl rand -hex 32`): the master secret the platform key provider derives each organization's key-wrapping key from. Every database's data (records, change log, index values, files) is encrypted under its own data key wrapped by it, so a node without it cannot create or open a database |
| `BOUNCER_ORIGIN_SEED` | ML-DSA-65 origin seed (`bqs_...`) from `generateOriginKeyPair()` in `@bouncer/client` |
| `WORKERD_CLUSTER_BUCKET` | Shared bucket URI: `s3://<bucket>/<prefix>` or `gs://<bucket>/<prefix>` |
| `WORKERD_CLUSTER_KEY` | 32+ byte random hex (`openssl rand -hex 32`) authenticating peer-to-peer traffic (or `WORKERD_CLUSTER_KEY_FILE`) |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_REGION` / `AWS_ENDPOINT_URL` | S3 credentials (or EKS Pod Identity / ECS / `GOOGLE_APPLICATION_CREDENTIALS` for `gs://`) |

Optional variables: `BOUNCER_ISSUER`, `BOUNCER_ORGS`, `BOUNCER_PRIVATE_APP` (`true` for internal HTTPS on port 443 such as Tailscale `*.ts.net` or split DNS; non-443 origins like `http://localhost:8787` auto-enable private-app mode), `BOUNCER_INSECURE_HTTP` (`true` to allow plain HTTP off loopback such as `http://10.0.0.5:8787`), `FEATURED_TEMPLATES`, `PLATFORM_ADMIN_SECRET` (for `/_admin/bootstrap` without Bouncer), `WORKLOAD_IDENTITY_KEY` (RS256 private key, PKCS#8 PEM, for customer-managed encryption keys: Flamingo signs workload identity tokens with it and publishes its public key at `PUBLIC_ORIGIN/.well-known/jwks.json`, which the key's cloud provider must be able to fetch; unset, organizations keep the platform key), `FLAMINGO_CLUSTER_PORT` (default `7000`), `FLAMINGO_CLUSTER_ADDR` (default `0.0.0.0:7000`), `FLAMINGO_CLUSTER_ADVERTISE` (auto-detected container IP if omitted).

### 1a. Signing in with hosted Bouncer (`https://bouncer.semistrict.com`)

Local (`http://localhost:8787`) and private-network (LAN / VPC / Tailscale) instances authenticate directly against `https://bouncer.semistrict.com` using `@bouncer/client` private apps—**no public tunnel or local Bouncer is required**.

- Any origin other than `https://` on port 443 is automatically registered with Bouncer on first login (`urn:bouncer:private:<hash of origin + seed>`). For an internal `https://` hostname on port 443 that Bouncer cannot reach, set `BOUNCER_PRIVATE_APP=true`.
- Generate your own `BOUNCER_ORIGIN_SEED` once (`generateOriginKeyPair()` from `@bouncer/client`) and keep it identical across all cluster nodes—the `(origin, seed)` pair is the app's identity and cannot be rotated.
- Private apps appear on Bouncer's consent screen as an "Unverified app" at your instance's origin and do not serve RFC 9728 protected-resource metadata for third-party MCP clients.

### 2. Object store requirements

`workerd` runs a startup storage probe and refuses to boot if the bucket does not strictly enforce:
- Conditional create (`If-None-Match: *`)
- Conditional overwrite (`If-Match`)
- Immediate read-after-write and list-after-write consistency

Supported out of the box: **AWS S3**, **Cloudflare R2** (`AWS_REGION=auto`), **Google Cloud Storage** (`gs://...`), and conditional-write-compliant self-hosted S3 servers such as **RustFS**.

Configure a bucket lifecycle rule to **abort incomplete multipart uploads** (e.g., after 1 day).

### 3. Networking, clocks, and rolling deploys

- **Private cluster network:** Peer-to-peer traffic on `--cluster-addr` is authenticated with `WORKERD_CLUSTER_KEY` but **unencrypted**. Keep port `7000` on a private VPC, Kubernetes pod network, WireGuard, or Tailscale—never expose it to the public internet.
- **NTP sync:** Keep node clocks synchronized (`workerd` exits if drift exceeds 2 seconds).
- **Graceful draining:** Point your load balancer's readiness probe at `GET http://<node>:7000/ready`. On `SIGTERM`, `/ready` flips to `503` immediately while `workerd` waits `WORKERD_SHUTDOWN_DELAY_MS`, then hands off active Durable Objects within `WORKERD_CLUSTER_STOP_TIMEOUT_MS`. Set your orchestrator's `stop_grace_period` / `terminationGracePeriodSeconds` higher than the sum of both.
- **Local `--data-dir`:** Put `/var/lib/flamingo` on fast local SSD; S3 is the durable source of truth, so nodes can be replaced freely.

### 4. `pages_preview` via CDP / `agent-browser`

`pages_preview` works off Cloudflare via `BROWSER_CDP_URL` (any Chrome DevTools Protocol endpoint). Each preview runs inside an isolated incognito `BrowserContext` and disconnects without closing the browser daemon:

- **Default in Docker Compose:** `compose.yaml` includes a `browser` sidecar (`chromedp/headless-shell`) sharing `proxy`'s network namespace, fronted internally by Caddy on `:9224` (`BROWSER_CDP_URL=http://proxy:9224`).
- **Using `agent-browser` on your host:** Start a session and pass its CDP URL (replacing `127.0.0.1` / `localhost` with `host.docker.internal` when Flamingo runs in Docker):
  ```bash
  agent-browser open about:blank
  CDP_URL=$(agent-browser get cdp-url | sed -E 's/(127\.0\.0\.1|localhost)/host.docker.internal/')
  BROWSER_CDP_URL="$CDP_URL" docker compose -f deploy/workerd/compose.yaml up -d
  ```

### 5. Known differences vs. Cloudflare Workers

- **PITR checkpoints:** `database_checkpoint` / `database_rollback` automatically uses the in-database snapshot fallback (stored encrypted, like the rest of the database's data) rather than Cloudflare's external PITR bookmark service. The snapshot holds documents, references, rules, roles and credentials, not files: a rollback keeps the database's files and recounts which documents reference them. LiveQuery sockets are closed on rollback and reconnect.
- **WebSocket reconnection:** If a node restarts or crashes, LiveQuery WebSockets hosted on that node close and reconnect cleanly through the load balancer.
