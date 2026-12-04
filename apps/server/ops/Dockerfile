# OpenSquadron server container image.
# Build from the repository root:
#   docker build -f apps/server/ops/Dockerfile -t opensquadron-server:local .
#
# Runs Node 24 directly over the TypeScript workspace sources (erasable syntax,
# matching .nvmrc and package.json engines). State lives under /var/lib/opensquadron
# (mounted persistent volume, mode 0700, owned by uid/gid node).

FROM node:24-bookworm-slim AS deps

WORKDIR /app

COPY package.json package-lock.json .npmrc .nvmrc ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/ packages/

RUN npm ci \
    --omit=dev \
    --workspace=@opensquadron/server \
    --include-workspace-root \
    --ignore-scripts \
    --no-audit \
    --no-fund \
  && npm cache clean --force

FROM node:24-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=27461 \
    DATABASE_PATH=/var/lib/opensquadron/opensquadron.sqlite \
    AGENT_KEYS_DIR=/var/lib/opensquadron/agent-keys

RUN install -d -m 0700 -o node -g node \
    /var/lib/opensquadron \
    /var/lib/opensquadron/agent-keys

COPY --chown=node:node --from=deps /app/node_modules /app/node_modules
COPY --chown=node:node package.json .npmrc .nvmrc ./
COPY --chown=node:node packages/ packages/
COPY --chown=node:node apps/server/package.json apps/server/tsconfig.json apps/server/
COPY --chown=node:node apps/server/src/ apps/server/src/
COPY --chown=node:node proof/gates/ proof/gates/
COPY --chown=node:node proof/rig-keys.json proof/rig-keys.json
COPY --chown=node:node apps/server/ops/entrypoint.sh /usr/local/bin/opensquadron-server-entrypoint

RUN chmod 0755 /usr/local/bin/opensquadron-server-entrypoint

USER node

EXPOSE 27461

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '27461') + '/v1/health', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["/usr/local/bin/opensquadron-server-entrypoint"]
CMD ["node", "apps/server/src/core/index.ts"]
