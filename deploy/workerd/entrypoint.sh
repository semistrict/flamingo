#!/usr/bin/env bash
set -euo pipefail

# Runtime launcher for self-hosted Flamingo on workerd (single-node or clustered).
# Checks the node's secrets, generates a Cap'n Proto config using `fromEnvironment` bindings so secrets are
# never written to disk, keeps outbound `internet` restricted to public addresses,
# optionally binds an explicit `external` capability for `BROWSER_CDP` (`site_preview`),
# and execs `workerd serve` as PID 1 so SIGTERM cleanly drains & hands off Durable Objects.

# --- Secrets -----------------------------------------------------------------------------------
# A node refuses to start with a secret that is missing, short, or one this repository once
# published as a development default. Every problem is reported at once, and no value is printed.

MIN_SECRET_BYTES=32

# Values earlier versions of compose.yaml shipped as defaults. Keep in sync with
# PUBLISHED_DEV_SECRETS in apps/cloudflare/src/lib/startup-secrets.ts.
PUBLISHED_DEV_SECRETS=(
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
  "bqs_jk4VM3Ls8xoBUnTkIIcU_BHzz31NYkk1FRxqtoF8itQ"
  "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
  "local-cluster-dev-secret"
  "rustfsadmin"
)

SECRET_PROBLEMS=()

is_published_dev_secret() {
  local value="$1" published
  for published in "${PUBLISHED_DEV_SECRETS[@]}"; do
    [[ "$value" == "$published" ]] && return 0
  done
  return 1
}

# check_secret NAME VALUE [MIN_BYTES]: an unset secret passes (see require_secret).
check_secret() {
  local name="$1" value="$2" min_bytes="${3:-$MIN_SECRET_BYTES}"
  local LC_ALL=C # ${#value} counts bytes
  [[ -n "$value" ]] || return 0
  if is_published_dev_secret "$value"; then
    SECRET_PROBLEMS+=("$name is a published development default")
  elif (( ${#value} < min_bytes )); then
    SECRET_PROBLEMS+=("$name is shorter than $min_bytes characters")
  fi
}

require_secret() {
  local name="$1"
  if [[ -z "${!name:-}" ]]; then
    SECRET_PROBLEMS+=("$name is not set")
  else
    check_secret "$name" "${!name}"
  fi
}

require_secret SESSION_SECRET
require_secret SECRETS_KEY

SIGN_IN_PROVIDER_RAW="$(printf '%s' "${SIGN_IN_PROVIDER:-}" | tr '[:upper:]' '[:lower:]')"
if [[ "$SIGN_IN_PROVIDER_RAW" == "oidc" || ( -z "$SIGN_IN_PROVIDER_RAW" && -n "${OIDC_ISSUER:-}" && -z "${BOUNCER_ORIGIN_SEED:-}" ) ]]; then
  EFFECTIVE_SIGN_IN="oidc"
elif [[ "$SIGN_IN_PROVIDER_RAW" == "none" ]]; then
  EFFECTIVE_SIGN_IN="none"
else
  EFFECTIVE_SIGN_IN="bouncer"
fi

if [[ "$EFFECTIVE_SIGN_IN" == "bouncer" ]]; then
  require_secret BOUNCER_ORIGIN_SEED
elif [[ "$EFFECTIVE_SIGN_IN" == "oidc" ]]; then
  if [[ -z "${OIDC_ISSUER:-}" ]]; then
    SECRET_PROBLEMS+=("OIDC_ISSUER is not set (required when SIGN_IN_PROVIDER=oidc)")
  fi
  if [[ -z "${OIDC_CLIENT_ID:-}" ]]; then
    SECRET_PROBLEMS+=("OIDC_CLIENT_ID is not set (required when SIGN_IN_PROVIDER=oidc)")
  fi
  check_secret BOUNCER_ORIGIN_SEED "${BOUNCER_ORIGIN_SEED:-}"
else
  check_secret BOUNCER_ORIGIN_SEED "${BOUNCER_ORIGIN_SEED:-}"
fi

if [[ -n "${BOUNCER_ORIGIN_SEED:-}" && ! "$BOUNCER_ORIGIN_SEED" =~ ^bqs_[A-Za-z0-9_-]{43}$ ]]; then
  SECRET_PROBLEMS+=("BOUNCER_ORIGIN_SEED is not an ML-DSA-65 origin seed ('bqs_' and 43 base64url characters)")
fi
check_secret PLATFORM_ADMIN_SECRET "${PLATFORM_ADMIN_SECRET:-}"
# External object-store credentials may be shorter than 32 chars (e.g. 20-char AWS access key IDs
# or bring-your-own S3-compatible secrets): only a published development default is rejected.
check_secret AWS_ACCESS_KEY_ID "${AWS_ACCESS_KEY_ID:-}" 1
check_secret AWS_SECRET_ACCESS_KEY "${AWS_SECRET_ACCESS_KEY:-}" 1

if [[ -n "${WORKERD_CLUSTER_BUCKET:-}" ]]; then
  if [[ -n "${WORKERD_CLUSTER_KEY:-}" ]]; then
    check_secret WORKERD_CLUSTER_KEY "$WORKERD_CLUSTER_KEY"
  elif [[ -n "${WORKERD_CLUSTER_KEY_FILE:-}" ]]; then
    if [[ -r "$WORKERD_CLUSTER_KEY_FILE" ]]; then
      check_secret WORKERD_CLUSTER_KEY_FILE "$(<"$WORKERD_CLUSTER_KEY_FILE")"
    else
      SECRET_PROBLEMS+=("WORKERD_CLUSTER_KEY_FILE ($WORKERD_CLUSTER_KEY_FILE) is not readable")
    fi
  else
    SECRET_PROBLEMS+=("WORKERD_CLUSTER_KEY (or WORKERD_CLUSTER_KEY_FILE) is not set, and WORKERD_CLUSTER_BUCKET is")
  fi
fi

if (( ${#SECRET_PROBLEMS[@]} > 0 )); then
  {
    echo "flamingo: refusing to start with unsafe secrets:"
    printf '  - %s\n' "${SECRET_PROBLEMS[@]}"
    echo "Fix: run ./init.sh in deploy/workerd to generate a .env of fresh secrets, then"
    echo "'docker compose up -d'. Without Compose, set each one to its own 'openssl rand -hex 32'"
    echo "(BOUNCER_ORIGIN_SEED: see deploy/workerd/.env.example)."
  } >&2
  exit 1
fi

# --- workerd configuration ------------------------------------------------------------------------

# The newest compatibility date this binary supports: the first line of `workerd --version`
# ("workerd 2026-12-16"; later lines name its components).
COMPAT_DATE="${WORKERD_COMPAT_DATE:-$(/usr/local/bin/workerd --version | awk 'NR == 1 { print $2 }')}"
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
  SITE_SUBDOMAIN_BASE
  SESSION_COOKIE_DOMAIN
  SESSION_SECRET
  SECRETS_KEY
  SIGN_IN_PROVIDER
  OIDC_NAME
  OIDC_ISSUER
  OIDC_CLIENT_ID
  OIDC_CLIENT_SECRET
  OIDC_SCOPES
  OIDC_ALLOWED_ORGS
  OIDC_MCP_CLIENT_IDS
  OIDC_CLI_CLIENT_ID
  OIDC_MCP_SCOPES
  OIDC_CLAIMS
  OIDC_DEFAULT_ROLES
  BOUNCER_ORIGIN_SEED
  BOUNCER_ISSUER
  BOUNCER_ORGS
  BOUNCER_WAITLIST
  BOUNCER_TEMPORARY_ACCOUNTS
  BOUNCER_TEMPORARY_ACCOUNT_TTL_SEC
  BOUNCER_PRIVATE_APP
  BOUNCER_INSECURE_HTTP
  TRUSTED_ISSUERS
  BROWSER_CDP_URL
  IMPORT_TEMPLATES
  PLATFORM_ADMIN_SECRET
  WORKLOAD_IDENTITY_KEY
)

ENV_BINDINGS=""
for var_name in "${ENV_VARS[@]}"; do
  if [[ -n "${!var_name:-}" ]]; then
    ENV_BINDINGS+="    (name = $(capnp_str "$var_name"), fromEnvironment = $(capnp_str "$var_name")),"$'\n'
  fi
done

# Optional explicit external-service binding for CDP browser (`site_preview`).
# This keeps `internet` restricted to public addresses while allowing `site_preview`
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

# Outbound internet allowlist & optional custom CA certificates (for private OIDC issuers / internal services).
INTERNET_ALLOW_LIST=()
if [[ -n "${WORKERD_INTERNET_ALLOW:-}" ]]; then
  IFS=',' read -r -a RAW_ALLOW <<< "$WORKERD_INTERNET_ALLOW"
  for entry in "${RAW_ALLOW[@]}"; do
    trimmed="$(printf '%s' "$entry" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -n "$trimmed" ]] && INTERNET_ALLOW_LIST+=("$(capnp_str "$trimmed")")
  done
fi
if (( ${#INTERNET_ALLOW_LIST[@]} == 0 )); then
  INTERNET_ALLOW_LIST=("\"public\"")
fi
INTERNET_ALLOW="$(IFS=', '; printf '%s' "${INTERNET_ALLOW_LIST[*]}")"

TRUSTED_CERTS_LIST=()
if [[ -n "${WORKERD_TRUSTED_CA_FILES:-}" ]]; then
  IFS=',' read -r -a RAW_CA_FILES <<< "$WORKERD_TRUSTED_CA_FILES"
  for ca_file in "${RAW_CA_FILES[@]}"; do
    trimmed="$(printf '%s' "$ca_file" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -n "$trimmed" ]] || continue
    if [[ ! -r "$trimmed" ]]; then
      echo "flamingo: WORKERD_TRUSTED_CA_FILES entry '$trimmed' is not readable" >&2
      exit 1
    fi
    TRUSTED_CERTS_LIST+=("$(jq -Rs . < "$trimmed")")
  done
fi
if [[ -n "${WORKERD_TRUSTED_CA_CERT:-}" ]]; then
  TRUSTED_CERTS_LIST+=("$(capnp_str "$WORKERD_TRUSTED_CA_CERT")")
fi

INTERNET_TLS_OPTIONS="trustBrowserCas = true"
if (( ${#TRUSTED_CERTS_LIST[@]} > 0 )); then
  TRUSTED_CERTS_JOINED="$(IFS=', '; printf '%s' "${TRUSTED_CERTS_LIST[*]}")"
  INTERNET_TLS_OPTIONS+=", trustedCertificates = [${TRUSTED_CERTS_JOINED}]"
fi

# workerd takes the text of the assets' _headers from its configuration, not from the directory.
ASSETS_CONFIG="$(jq -cn --rawfile headers /app/assets/_headers '{headers: $headers}')"

cat > "$CONFIG_PATH" <<EOF
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "internet", network = (allow = [${INTERNET_ALLOW}], tlsOptions = (${INTERNET_TLS_OPTIONS}))),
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
    (name = "assets-router", assets = (path = "/app/assets", userWorker = "flamingo", config = $(capnp_str "$ASSETS_CONFIG"))),
  ],
  sockets = [
    (name = "http", address = $(capnp_str "$HTTP_ADDR"), http = (), service = "assets-router"),
  ],
);

const flamingoWorker :Workerd.Worker = (
  modules = [
${MODULES}  ],
  compatibilityDate = $(capnp_str "$COMPAT_DATE"),
  # The Worker is built for Node.js APIs, as on Cloudflare (apps/cloudflare/cloudflare.config.ts).
  compatibilityFlags = ["nodejs_compat"],
  globalOutbound = "internet",
  durableObjectNamespaces = [
    (className = "OrgDO", uniqueKey = $(capnp_str "${WORKER_NAME}-OrgDO"), enableSql = true),
    (className = "UserDO", uniqueKey = $(capnp_str "${WORKER_NAME}-UserDO"), enableSql = true),
    (className = "MemberDO", uniqueKey = $(capnp_str "${WORKER_NAME}-MemberDO"), enableSql = true),
    (className = "DatabaseDO", uniqueKey = $(capnp_str "${WORKER_NAME}-DatabaseDO"), enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  # No Durable Object bindings: Flamingo reaches its namespaces through \`ctx.exports\`.
  bindings = [
    (name = "ASSETS_BUCKET", r2Bucket = (name = "assets-r2", props = (json = $(capnp_str "{\"bucket\": \"${ASSETS_BUCKET_NAME}\"}")))),
    # code_execute code and stored bindings (flamingo:bindings) run in isolates of their own.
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
