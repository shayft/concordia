# syntax=docker/dockerfile:1
# Concordia in server mode: password login, data in /data, optional Claude Code and Codex CLIs.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
RUN npm install --global pnpm@11.25.0
WORKDIR /app
# Manifests first so dependency installation is cached across source edits.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/protocol/package.json packages/protocol/
COPY packages/providers/package.json packages/providers/
COPY packages/runtimes/package.json packages/runtimes/
COPY packages/store/package.json packages/store/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @concordia/web build

FROM ${NODE_IMAGE}
# Install the agent CLIs into the image so members can use subscription logins.
# Set INSTALL_CLIS=false for an API-only image.
ARG INSTALL_CLIS=true
ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git tini \
  && rm -rf /var/lib/apt/lists/* \
  && if [ "$INSTALL_CLIS" = "true" ]; then \
       npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
       && npm cache clean --force; \
     fi

WORKDIR /app
COPY --from=build --chown=root:root /app /app

# The application refuses a data directory that other users can read.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
ENV NODE_ENV=production \
    CONCORDIA_DATA_DIR=/data \
    CONCORDIA_HOST=0.0.0.0 \
    CONCORDIA_PORT=8080
USER node
VOLUME ["/data", "/home/node"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CONCORDIA_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# tini reaps orphaned CLI processes and forwards SIGTERM so the server can stop cleanly.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]
