#!/usr/bin/env bash
# Installs what building the compiler's wasm (build.ts) needs: the Rust toolchain
# `rust-toolchain.toml` pins, with its wasm target; wasm-pack (WASM_PACK_VERSION below); and the
# wasm-bindgen CLI of the version Cargo.lock pins. wasm-pack would fetch that itself, but its
# Linux download needs a newer glibc than Debian 12 has on aarch64: these are static (musl)
# builds, and wasm-pack uses a wasm-bindgen on PATH of the right version. Safe to run again: it
# installs only what is missing. Rust's host builds (build scripts, proc macros) need a C linker.
#
# Usage: install-toolchain.sh [BIN_DIR]
#   BIN_DIR: where wasm-pack and wasm-bindgen go, and links to rustup's commands when this
#   installs rustup (default: $CARGO_HOME/bin, which rustup puts its commands in). It must be on PATH.
set -euo pipefail

WASM_PACK_VERSION=0.14.0

cd "$(dirname "$0")/.."
cargo_bin="${CARGO_HOME:-$HOME/.cargo}/bin"
bin_dir="${1:-$cargo_bin}"
mkdir -p "$bin_dir"
export PATH="$bin_dir:$cargo_bin:$PATH"

if ! command -v rustup >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs |
    sh -s -- -y --no-modify-path --profile minimal --default-toolchain none
  if [[ "$bin_dir" != "$cargo_bin" ]]; then
    for command in rustup cargo rustc; do ln -sf "$cargo_bin/$command" "$bin_dir/$command"; done
  fi
fi
# The toolchain and targets rust-toolchain.toml names.
rustup toolchain install --no-self-update

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-musl ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-musl ;;
  Darwin-x86_64) target=x86_64-apple-darwin ;;
  Darwin-arm64) target=aarch64-apple-darwin ;;
  *) echo "No wasm-pack or wasm-bindgen release for $(uname -sm): cargo install them" >&2; exit 1 ;;
esac

# install TOOL VERSION URL: TOOL from the release archive at URL, unless TOOL --version is VERSION.
install() {
  local tool=$1 version=$2 url=$3
  [[ "$("$tool" --version 2>/dev/null || true)" == "$tool $version" ]] && return
  local release
  release="$(basename "$url" .tar.gz)"
  curl --proto '=https' --tlsv1.2 -fsSL "$url" | tar -xzO "$release/$tool" >"$bin_dir/$tool.tmp"
  chmod +x "$bin_dir/$tool.tmp"
  mv "$bin_dir/$tool.tmp" "$bin_dir/$tool"
}

install wasm-pack "$WASM_PACK_VERSION" \
  "https://github.com/wasm-bindgen/wasm-pack/releases/download/v$WASM_PACK_VERSION/wasm-pack-v$WASM_PACK_VERSION-$target.tar.gz"

wasm_bindgen_version="$(awk '$0 == "name = \"wasm-bindgen\"" { getline; gsub(/version = |"/, ""); print }' Cargo.lock)"
install wasm-bindgen "$wasm_bindgen_version" \
  "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$wasm_bindgen_version/wasm-bindgen-$wasm_bindgen_version-$target.tar.gz"

# GitHub Actions: later steps find what this installed.
if [[ -n "${GITHUB_PATH:-}" ]]; then
  echo "$bin_dir" >>"$GITHUB_PATH"
  echo "$cargo_bin" >>"$GITHUB_PATH"
fi
