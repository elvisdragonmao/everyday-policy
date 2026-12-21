FROM node:24.15.0-bookworm-slim AS build

WORKDIR /workspace
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
# db/ (migrate.js + migrations) so the one-shot `migrate` compose service can run `pnpm db:migrate`
# from this build stage (`target: build`). Not copied into the slim runtime below.
COPY db ./db
ARG VITE_ANALYTICS_SCRIPT_URL
ARG VITE_UMAMI_WEBSITE_ID
ARG VITE_UMAMI_DOMAINS
ARG VITE_GA_MEASUREMENT_ID
RUN pnpm build && pnpm --filter @everyday-policy/api deploy --prod /out

FROM node:24.15.0-bookworm-slim AS runtime

ENV NODE_ENV=production \
    WEB_ROOT=/app/public \
    CODEX_HOME=/app/.codex \
    CLAUDE_CONFIG_DIR=/app/.claude \
    CHROMIUM_PATH=/usr/bin/chromium

WORKDIR /app
# chromium and the CJK fonts measure answer cards before they are shown (apps/api card-check.ts).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates chromium fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
# `script` (bsdutils) gives `claude setup-token` the terminal it needs for the admin-panel login.
RUN npm install -g @openai/codex@0.174.0 @anthropic-ai/claude-code@2.1.341 \
    && install -d -m 700 -o node -g node /app/.codex /app/.claude /home/node/.config/everyday-policy/api-keys /home/node/.config/chromium /var/log/everyday-policy
COPY --chown=node:node --from=build /out/ ./
COPY --chown=node:node --from=build /workspace/apps/web/dist/ ./public/

USER node
# Exercise the actual renderer as the runtime user, without a database or AI account.
RUN --network=none node --input-type=module -e "import { checkRenderer, closeCardBrowser } from './dist/features/pages/card-tools.js'; try { await checkRenderer() } finally { await closeCardBrowser() }"
# Dokploy checks out main. Archives without git metadata still get a stable build identifier.
RUN --mount=type=bind,target=/source,ro node /source/ops/build-revision.mjs
EXPOSE 3000
CMD ["node", "dist/server.js"]
