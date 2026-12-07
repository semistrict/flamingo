#!/usr/bin/env bash
set -euo pipefail

# Runtime launcher for self-hosted Flamingo on workerd (single-node or clustered).
# Generates a Cap'n Proto config using `fromEnvironment` bindings so secrets are
# never written to disk, keeps outbound `internet` restricted to public addresses,
# optionally binds an explicit `external` capability for `BROWSER_CDP` (`pages_preview`),
# and execs `workerd serve` as PID 1 so SIGTERM cleanly drains & hands off Durable Objects.

require_env() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    echo "flamingo: required environment variable '$name' is not set" >&2
    exit 1
  fi
}

require_env SESSION_SECRET
require_env SECRETS_KEY
require_env BOUNCER_ORIGIN_SEED

if [[ -n "${WORKERD_CLUSTER_BUCKET:-}" ]]; then
  if [[ -z "${WORKERD_CLUSTER_KEY:-}" && -z "${WORKERD_CLUSTER_KEY_FILE:-}" ]]; then
    echo "flamingo: cluster mode requires WORKERD_CLUSTER_KEY or WORKERD_CLUSTER_KEY_FILE" >&2
    exit 1
  fi
fi

COMPAT_DATE="${WORKERD_COMPAT_DATE:-$(/usr/local/bin/workerd --version | awk '{print $2}')}"
WORKER_NAME="${FLAMINGO_WORKER_NAME:-flamingo}"
ASSETS_BUCKET_NAME="${FLAMINGO_ASSETS_BUCKET_NAME:-flamingo-assets}"
HTTP_ADDR="${FLAMINGO_HTTP_ADDR:-*:8787}"
DATA_DIR="${FLAMINGO_DATA_DIR:-/var/lib/flamingo}"
CONFIG_PATH="${FLAMINGO_CONFIG_PATH:-/app/flamingo.capnp}"

mkdir -p "$DATA_DIR/do" "$DATA_DIR/r2"

# Escape a value as a Cap'n Proto double-quoted string literal.
capnp_str() {
  printf '%s' "$1" | jq -Rs .
}

# Build module entries for `/app/bundle/index.js` (must be first: main module) and all Vite-emitted ESM chunks.
MODULES="    (name = \"index.js\", esModule = embed \"bundle/index.js\"),"$'\n'
while IFS= read -r rel; do
  MODULES+="    (name = $(capnp_str "$rel"), esModule = embed $(capnp_str "bundle/$rel")),"$'\n'
done < <(cd /app/bundle && find . -type f -name '*.js' ! -path './index.js' | sed 's|^\./||' | sort)

# Bind only non-empty environment variables via `fromEnvironment` (zero secrets on disk).
ENV_VARS=(
  PUBLIC_ORIGIN
  SESSION_SECRET
  SECRETS_KEY
  BOUNCER_ORIGIN_SEED
  BOUNCER_ISSUER
  BOUNCER_ORGS
  BOUNCER_WAITLIST
  BOUNCER_PRIVATE_APP
  BOUNCER_INSECURE_HTTP
  BROWSER_CDP_URL
  FEATURED_TEMPLATES
  FEATURED_EXTENSIONS
  PLATFORM_ADMIN_SECRET
  WORKLOAD_IDENTITY_KEY
)

ENV_BINDINGS=""
for var_name in "${ENV_VARS[@]}"; do
  if [[ -n "${!var_name:-}" ]]; then
    ENV_BINDINGS+="    (name = $(capnp_str "$var_name"), fromEnvironment = $(capnp_str "$var_name")),"$'\n'
  fi
done

# Optional explicit external-service binding for CDP browser (`pages_preview`).
# This keeps `internet` restricted to public addresses while allowing `pages_preview`
# to reach a private-network Chromium sidecar (e.g. `proxy:9224`) or host `agent-browser`.
CDP_SERVICE=""
CDP_BINDING=""
if [[ -n "${BROWSER_CDP_URL:-}" ]]; then
  CDP_PROTO="${BROWSER_CDP_URL%%://*}"
  CDP_REST="${BROWSER_CDP_URL#*://}"
  CDP_HOSTPORT="${CDP_REST%%/*}"
  if [[ "$CDP_PROTO" == "https" || "$CDP_PROTO" == "wss" ]]; then
    [[ "$CDP_HOSTPORT" == *:* ]] || CDP_HOSTPORT="${CDP_HOSTPORT}:443"
    CDP_SERVICE="    (name = \"browser-cdp\", external = (address = $(capnp_str "$CDP_HOSTPORT"), https = (tlsOptions = (trustBrowserCas = true)))),"
  else
    [[ "$CDP_HOSTPORT" == *:* ]] || CDP_HOSTPORT="${CDP_HOSTPORT}:80"
    CDP_SERVICE="    (name = \"browser-cdp\", external = (address = $(capnp_str "$CDP_HOSTPORT"), http = ())),"
  fi
  CDP_BINDING="    (name = \"BROWSER_CDP\", service = \"browser-cdp\"),"
fi

cat > "$CONFIG_PATH" <<EOF
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true))),
    (name = "do-storage", disk = (path = $(capnp_str "$DATA_DIR/do"), writable = true)),
    (name = "r2-local", disk = (path = $(capnp_str "$DATA_DIR/r2"), writable = true)),
    (name = "assets-blobs", bucket = (path = "r2", localDisk = "r2-local")),
    (name = "assets-r2", worker = (
      modules = [
        (name = "r2.js", bundled = "/workerd/r2.js"),
      ],
      compatibilityDate = $(capnp_str "$COMPAT_DATE"),
      bindings = [
        (name = "BLOBS", service = "assets-blobs"),
      ],
    )),
${CDP_SERVICE}
    (name = "flamingo", worker = .flamingoWorker),
    (name = "assets-router", assets = (path = "/app/assets", userWorker = "flamingo")),
  ],
  sockets = [
    (name = "http", address = $(capnp_str "$HTTP_ADDR"), http = (), service = "assets-router"),
  ],
);

const flamingoWorker :Workerd.Worker = (
  modules = [
${MODULES}  ],
  compatibilityDate = $(capnp_str "$COMPAT_DATE"),
  globalOutbound = "internet",
  durableObjectNamespaces = [
    (className = "OrgDO", uniqueKey = $(capnp_str "${WORKER_NAME}-OrgDO"), enableSql = true),
    (className = "UserDO", uniqueKey = $(capnp_str "${WORKER_NAME}-UserDO"), enableSql = true),
    (className = "MemberDO", uniqueKey = $(capnp_str "${WORKER_NAME}-MemberDO"), enableSql = true),
    (className = "DatabaseDO", uniqueKey = $(capnp_str "${WORKER_NAME}-DatabaseDO"), enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "ORG_DO", durableObjectNamespace = "OrgDO"),
    (name = "USER_DO", durableObjectNamespace = "UserDO"),
    (name = "MEMBER_DO", durableObjectNamespace = "MemberDO"),
    (name = "DATABASE_DO", durableObjectNamespace = "DatabaseDO"),
    (name = "ASSETS_BUCKET", r2Bucket = (name = "assets-r2", props = (json = $(capnp_str "{\"bucket\": \"${ASSETS_BUCKET_NAME}\"}")))),
    # Database tools (flamingo:tools) and tools_run code run in isolates of their own.
    (name = "LOADER", workerLoader = ()),
${CDP_BINDING}
${ENV_BINDINGS}  ],
);
EOF

ARGS=(
  serve
  --experimental
)

if [[ "${FLAMINGO_VERBOSE:-false}" == "true" ]]; then
  ARGS+=(--verbose)
fi

if [[ -n "${WORKERD_CLUSTER_BUCKET:-}" ]]; then
  CLUSTER_PORT="${FLAMINGO_CLUSTER_PORT:-7000}"
  NODE_IP="${FLAMINGO_NODE_IP:-$(hostname -i 2>/dev/null | awk '{print $1}')}"
  CLUSTER_ADDR="${FLAMINGO_CLUSTER_ADDR:-0.0.0.0:${CLUSTER_PORT}}"
  CLUSTER_ADVERTISE="${FLAMINGO_CLUSTER_ADVERTISE:-${NODE_IP}:${CLUSTER_PORT}}"

  if [[ -z "$NODE_IP" && -z "${FLAMINGO_CLUSTER_ADVERTISE:-}" ]]; then
    echo "flamingo: unable to determine container IP; set FLAMINGO_CLUSTER_ADVERTISE=<private-ip>:<port>" >&2
    exit 1
  fi

  ARGS+=(--cluster-addr "$CLUSTER_ADDR" --cluster-advertise "$CLUSTER_ADVERTISE")
  echo "flamingo: starting clustered workerd (http=${HTTP_ADDR}, cluster=${CLUSTER_ADDR}, advertise=${CLUSTER_ADVERTISE}, bucket=${WORKERD_CLUSTER_BUCKET})" >&2
else
  echo "flamingo: starting standalone workerd (http=${HTTP_ADDR}, data_dir=${DATA_DIR})" >&2
fi

exec /usr/local/bin/workerd "${ARGS[@]}" "$CONFIG_PATH"
