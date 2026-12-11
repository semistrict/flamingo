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

if [ "$(uname -s)" = "Linux" ] && ! command -v rsync >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  sudo apt-get update -qq && sudo apt-get install -y -qq rsync
fi

pnpm install --frozen-lockfile
