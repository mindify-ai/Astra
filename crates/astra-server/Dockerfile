# syntax=docker/dockerfile:1
# check=skip=SecretsUsedInArgOrEnv
# astra-server container image: the relay, with the built web app beside it.
# Build from the repository root (BuildKit):
#   docker build -f crates/astra-server/Dockerfile \
#     --build-arg VITE_ASTRA_RELAY_URL=https://goastra.cloud.run \
#     --build-arg VITE_CLERK_PUBLISHABLE_KEY=pk_live_… \
#     -t astra-server .
# Runtime config is environment-only (PORT, DATABASE_URL, ASTRA_JWT_SECRET, ...; see crates/astra-server/src/lib.rs).
# ASTRA_WEB_DIR points at the web app, so one service can be all of Astra (a *.cloud.run custom URL). Behind the
# load balancer only the relay's paths reach it, so the web app here is never served there. The VITE_* build args
# are public (a Clerk publishable key is not a secret), hence the skipped check above.

FROM node:22-bookworm-slim AS web
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
# Dependencies first, so source changes reuse this layer.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY apps/desktop/package.json apps/desktop/
COPY packages/app/package.json packages/app/
COPY packages/client/package.json packages/client/
COPY packages/thermal/package.json packages/thermal/
COPY packages/tokens/package.json packages/tokens/
COPY packages/ui/package.json packages/ui/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --filter "@astra/web..."
COPY tsconfig.base.json ./
COPY fixtures fixtures
COPY apps/web apps/web
COPY packages packages
ARG VITE_ASTRA_RELAY_URL=""
ARG VITE_CLERK_PUBLISHABLE_KEY=""
ARG VITE_POSTHOG_KEY=""
ARG VITE_POSTHOG_HOST=""
RUN pnpm --filter @astra/web build

FROM rust:1-bookworm AS builder
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake clang \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
COPY fixtures/ fixtures/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p astra-server \
    && cp target/release/astra-server /usr/local/bin/astra-server

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=builder /usr/local/bin/astra-server /usr/local/bin/astra-server
COPY --from=web /src/apps/web/dist /srv/web
ENV PORT=8080 ASTRA_WEB_DIR=/srv/web
EXPOSE 8080
USER nonroot
ENTRYPOINT ["/usr/local/bin/astra-server"]
