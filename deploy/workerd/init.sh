#!/usr/bin/env bash
set -euo pipefail

# Writes deploy/workerd/.env from .env.example with every secret freshly generated.
#
#   ./init.sh           # refuses to touch an existing .env
#   ./init.sh --force   # replaces it, keeping the old one as .env.backup-<timestamp>
#
# Replacing .env on a deployment that holds data makes that data unreadable (SECRETS_KEY) and the
# instance a new app to Bouncer (BOUNCER_ORIGIN_SEED): restore the backup if that was not intended.

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$DIR/.env.example"
TARGET="$DIR/.env"

usage() {
  echo "usage: $(basename "$0") [--force]" >&2
  exit 2
}

FORCE=false
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=true ;;
    *) usage ;;
  esac
done

command -v openssl >/dev/null || {
  echo "init.sh: openssl is required to generate secrets" >&2
  exit 1
}

if [[ -e "$TARGET" && "$FORCE" != true ]]; then
  echo "init.sh: $TARGET already exists and was left untouched." >&2
  echo "Its secrets protect existing data. To replace it anyway: ./init.sh --force" >&2
  exit 1
fi

hex_secret() {
  openssl rand -hex 32
}

# `bqs_` and 32 random bytes in unpadded base64url: an ML-DSA-65 origin key seed, as
# `generateOriginKeyPair()` from @bouncer/client returns.
origin_seed() {
  printf 'bqs_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
}

umask 077
NEW="$(mktemp "$DIR/.env.new.XXXXXX")"
trap 'rm -f "$NEW"' EXIT

# Fill the template's empty `NAME=` line for each secret; everything else is copied as is.
SESSION_SECRET="$(hex_secret)" \
SECRETS_KEY="$(hex_secret)" \
BOUNCER_ORIGIN_SEED="$(origin_seed)" \
WORKERD_CLUSTER_KEY="$(hex_secret)" \
AWS_ACCESS_KEY_ID="flamingo$(openssl rand -hex 6)" \
AWS_SECRET_ACCESS_KEY="$(hex_secret)" \
awk '
  BEGIN {
    split("SESSION_SECRET SECRETS_KEY BOUNCER_ORIGIN_SEED WORKERD_CLUSTER_KEY AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY", names, " ")
    for (i in names) pending[names[i]] = 1
  }
  /^[A-Z_]+=$/ {
    name = substr($0, 1, length($0) - 1)
    if (name in pending) {
      print name "=" ENVIRON[name]
      delete pending[name]
      next
    }
  }
  { print }
  END {
    for (name in pending) {
      print "init.sh: .env.example has no empty " name "= line" > "/dev/stderr"
      failed = 1
    }
    exit failed
  }
' "$TEMPLATE" > "$NEW"

if [[ -e "$TARGET" ]]; then
  BACKUP="$TARGET.backup-$(date +%Y%m%d-%H%M%S)"
  mv "$TARGET" "$BACKUP"
  echo "Kept the previous configuration as $BACKUP"
fi
mv "$NEW" "$TARGET"

cat <<EOF
Wrote $TARGET with fresh secrets (readable only by you).

Next:
  1. Back up .env somewhere safe. Losing SECRETS_KEY or BOUNCER_ORIGIN_SEED cannot be undone.
  2. docker compose -f "$DIR/compose.yaml" up -d --build
  3. Open http://localhost:8787
EOF
