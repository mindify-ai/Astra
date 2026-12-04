# syntax=docker/dockerfile:1
# check=skip=SecretsUsedInArgOrEnv
# Astra web app (apps/web) for Cloud Run: the static Vite build, served by nginx on port 8080 as a non-root user.
#
# Build from the repository root. VITE_* values are public and are baked into the bundle at build time:
#   docker build -f apps/web/Dockerfile \
#     --build-arg VITE_ASTRA_RELAY_URL=https://sync.example.com \
#     --build-arg VITE_CLERK_PUBLISHABLE_KEY=pk_live_… \
#     -t astra-web .
#
# The VITE_* build args are public (a Clerk publishable key is not a secret), hence the skipped check above.
# apps/web/Dockerfile.dockerignore picks the build context (the root .dockerignore is for the relay image).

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

FROM nginxinc/nginx-unprivileged:1.28-alpine
# Listen wherever Cloud Run says: the image renders templates/*.template into conf.d with $PORT at start.
ENV PORT=8080
RUN rm -f /etc/nginx/conf.d/default.conf
COPY apps/web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /src/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
