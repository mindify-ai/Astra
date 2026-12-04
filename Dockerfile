# Astra web app (apps/web) for Cloud Run: the static Vite build, served by nginx as a non-root user on $PORT (8080).
#
# This is the repository's default image, so Cloud Run's "deploy from repository" (Dockerfile at /Dockerfile) and
# `gcloud run deploy --source .` build it with no extra settings. The sync relay has its own image:
# crates/astra-server/Dockerfile.
#
# VITE_* values are public (a Clerk publishable key is not a secret) and are baked into the bundle at build time:
#   docker build --platform linux/amd64 \
#     --build-arg VITE_ASTRA_RELAY_URL=https://sync.example.com \
#     --build-arg VITE_CLERK_PUBLISHABLE_KEY=pk_live_… \
#     -t astra-web .
# Works with BuildKit and with the classic builder (Cloud Build's default docker step).

FROM node:22-bookworm-slim AS build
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
RUN pnpm install --frozen-lockfile --filter "@astra/web..."

COPY tsconfig.base.json ./
COPY fixtures fixtures
COPY packages packages
COPY apps/web apps/web

ARG VITE_ASTRA_RELAY_URL=""
ARG VITE_CLERK_PUBLISHABLE_KEY=""
ARG VITE_POSTHOG_KEY=""
ARG VITE_POSTHOG_HOST=""
RUN pnpm --filter @astra/web build

FROM nginxinc/nginx-unprivileged:1.28-alpine
# Listen wherever Cloud Run says: the image renders templates/*.template into conf.d with $PORT at start.
ENV PORT=8080
RUN rm -f /etc/nginx/conf.d/default.conf
COPY apps/web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
