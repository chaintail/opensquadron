# OpenSquadron web container image.
# Build from the repository root:
#   docker build -f apps/web/ops/Dockerfile -t opensquadron-web:local .
#
# Stage 1 builds the static Vite bundle with Node 24 over the npm workspace.
# Stage 2 serves the static site with Caddy 2 and reverse-proxies /v1/* to the
# local API server on 127.0.0.1:27461 so browser requests stay same-origin
# behind Cloudflare Access. No key, token or private endpoint enters the bundle.

FROM node:24-bookworm-slim AS builder

WORKDIR /app

ARG VITE_SERVER_URL=https://app.opensquadron.com
ARG VITE_LANDING_SQUADRON=
ARG VITE_REPO_URL=
ARG VITE_APK_URL=
ARG ANDROID_CERT_SHA256=

COPY package.json package-lock.json .npmrc .nvmrc tsconfig.base.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/server/package.json apps/server/package.json
COPY packages/ packages/

RUN npm ci --no-audit --no-fund

COPY docs/decisions/owner.json docs/decisions/owner.json
COPY proof/ proof/
COPY apps/web/index.html apps/web/tsconfig.json apps/web/vite.config.ts apps/web/
COPY apps/web/public/ apps/web/public/
COPY apps/web/src/ apps/web/src/

ENV VITE_SERVER_URL=${VITE_SERVER_URL} \
    VITE_LANDING_SQUADRON=${VITE_LANDING_SQUADRON} \
    VITE_REPO_URL=${VITE_REPO_URL} \
    VITE_APK_URL=${VITE_APK_URL} \
    ANDROID_CERT_SHA256=${ANDROID_CERT_SHA256}

RUN npm -w @opensquadron/web run build \
  && rm -f /app/apps/web/dist/_headers

FROM caddy:2-alpine AS runtime

ENV XDG_CONFIG_HOME=/tmp/caddy-config \
    XDG_DATA_HOME=/tmp/caddy-data \
    HOME=/tmp

RUN addgroup -g 10001 -S app \
  && adduser -u 10001 -S -G app -H -s /sbin/nologin app

COPY --from=builder --chown=10001:10001 /app/apps/web/dist /srv
COPY --chown=10001:10001 apps/web/ops/Caddyfile /etc/caddy/Caddyfile

RUN caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

USER 10001:10001

EXPOSE 27462

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["wget", "-q", "-T", "4", "--spider", "http://127.0.0.1:27462/healthz"]

CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
