#!/usr/bin/env bash
# hotbed: every-pull
set -eo pipefail

if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    corepack enable --install-directory "${HOTBED_BIN:-/usr/local/bin}"
    corepack prepare pnpm@10.34.0 --activate
  else
    npm install --prefix "${HOTBED_BIN%/bin}" -g pnpm@10.34.0
  fi
fi

pnpm install --frozen-lockfile
