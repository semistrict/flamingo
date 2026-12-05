#!/usr/bin/env bash
set -eo pipefail

if [ "$(uname -s)" = "Linux" ] && command -v sudo >/dev/null 2>&1; then
  sudo env PATH="$PATH" pnpm --filter @flamingo/e2e exec playwright install-deps chromium
fi

pnpm --filter @flamingo/e2e exec playwright install chromium
