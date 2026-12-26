# syntax=docker/dockerfile:1.7

# Base images are pinned to exact versions, so a rebuild never picks up a new one unasked. To pin
# by digest as well, or to upgrade, see "Image versions" in deploy/workerd/README.md.
ARG WORKERD_IMAGE=cloudflare/workerd:1.20261216.1
ARG NODE_IMAGE=node:24.24.0-bookworm-slim
ARG RUNTIME_IMAGE=debian:bookworm-20261123-slim

FROM ${WORKERD_IMAGE} AS workerd-bin

FROM ${NODE_IMAGE} AS builder
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gcc git libc6-dev \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable && corepack prepare pnpm@10.34.0 --activate

WORKDIR /src

# The code compiler is Rust, built to wasm during the Worker's build: its toolchain and wasm-pack
# (gcc links Rust's build scripts).
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
COPY packages/code-compiler/rust-toolchain.toml packages/code-compiler/Cargo.lock packages/code-compiler/
COPY packages/code-compiler/scripts/install-toolchain.sh packages/code-compiler/scripts/install-toolchain.sh
RUN packages/code-compiler/scripts/install-toolchain.sh

# Copy manifests first for dependency-layer caching.
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/commands/package.json packages/commands/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/client/package.json packages/client/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/code-compiler/package.json packages/code-compiler/package.json
COPY packages/declarations/package.json packages/declarations/package.json
COPY packages/react/package.json packages/react/package.json
COPY packages/site-build/package.json packages/site-build/package.json
COPY packages/templates/package.json packages/templates/package.json
COPY apps/cloudflare/package.json apps/cloudflare/package.json
COPY tests/e2e/package.json tests/e2e/package.json

RUN pnpm install --frozen-lockfile

COPY packages packages
COPY apps/cloudflare apps/cloudflare
# The Worker's build runs that of built-in React, which puts the license in its npm package.
COPY LICENSE LICENSE
# The Worker's build extracts templates/ from the commit checked out (packages/templates).
COPY .git .git

RUN pnpm --filter @flamingo/cloudflare build

FROM ${RUNTIME_IMAGE} AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl jq \
  && rm -rf /var/lib/apt/lists/*

COPY --from=workerd-bin /usr/local/bin/workerd /usr/local/bin/workerd

RUN groupadd --gid 10001 flamingo \
  && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin flamingo \
  && mkdir -p /app /var/lib/flamingo \
  && chown -R flamingo:flamingo /app /var/lib/flamingo

COPY --from=builder --chown=flamingo:flamingo \
  /src/apps/cloudflare/.cloudflare/output/v1/workers/default/bundle /app/bundle
COPY --from=builder --chown=flamingo:flamingo \
  /src/apps/cloudflare/.cloudflare/output/v1/workers/default/assets /app/assets
COPY --chmod=0755 deploy/workerd/entrypoint.sh /usr/local/bin/flamingo-entrypoint

USER flamingo
WORKDIR /app

ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    FLAMINGO_HTTP_ADDR=*:8787 \
    FLAMINGO_DATA_DIR=/var/lib/flamingo \
    FLAMINGO_CLUSTER_PORT=7000

EXPOSE 8787 7000
VOLUME ["/var/lib/flamingo"]

ENTRYPOINT ["/usr/local/bin/flamingo-entrypoint"]
