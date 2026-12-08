#!/usr/bin/env bash
# What building the code compiler's wasm (Rust, packages/code-compiler/build.ts) needs: the pinned
# Rust toolchain and wasm-pack. The wasm itself builds with whatever first needs it (typecheck).
# hotbed: every-pull
set -eo pipefail

packages/code-compiler/scripts/install-toolchain.sh "${HOTBED_BIN:-}"
