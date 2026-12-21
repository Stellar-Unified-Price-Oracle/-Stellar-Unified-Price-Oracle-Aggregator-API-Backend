# Built from the workspace root, because the service depends on the
# @stellar-oracle/types, vault-client, ssrf-guard and ws-guard workspace
# packages (issues #1064, #1065):
#
#   docker build -f services/aggregator/Dockerfile .

FROM node:26-alpine AS builder
WORKDIR /app

COPY . .
RUN npm ci --ignore-scripts \
 && npm run build:packages \
 && npm run build:aggregator

FROM node:26-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Pull the patched Alpine packages (libssl3 among them) that clear the
# HIGH-severity OS CVEs the container scan gates on.
RUN apk upgrade --no-cache

# Every workspace manifest must be present for npm to resolve the lockfile,
# but only this service's dependency closure is installed
# (--workspace + --include-workspace-root=false), so the image does not carry
# the other service's dependencies. scripts/check-docker-workspaces.mjs
# derives the runtime workspace list from the workspace graph and fails CI
# if a package is missing here.
COPY package.json package-lock.json ./
COPY packages/types/package.json packages/types/
COPY packages/vault-client/package.json packages/vault-client/
COPY packages/ssrf-guard/package.json packages/ssrf-guard/
COPY packages/ws-guard/package.json packages/ws-guard/
COPY packages/sdk-bindings/package.json packages/sdk-bindings/
COPY api/package.json api/
COPY services/aggregator/package.json services/aggregator/
RUN npm ci --omit=dev --ignore-scripts \
      --workspace=@stellar-oracle/aggregator --include-workspace-root=false \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm \
           /usr/local/bin/npx \
           /usr/local/bin/corepack

# Runtime workspace packages this service actually requires at startup.
COPY --from=builder /app/packages/types/dist packages/types/dist
COPY --from=builder /app/packages/vault-client/dist packages/vault-client/dist
COPY --from=builder /app/packages/ssrf-guard/dist packages/ssrf-guard/dist
COPY --from=builder /app/packages/ws-guard/dist packages/ws-guard/dist
COPY --from=builder /app/services/aggregator/dist dist

# Writable paths only; everything else stays root-owned and read-only to the
# runtime user.
RUN mkdir -p /app/data /app/logs && chown -R node:node /app/data /app/logs
USER node

# PORT (4000) is an offset base and is never bound: WebSocket listens on
# PORT + 1 (4001) and health + /metrics on PORT + 2 (4002). See issue #590.
EXPOSE 4001 4002
CMD ["node", "dist/index.js"]
