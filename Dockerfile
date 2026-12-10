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
    CODEX_HOME=/app/.codex

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g @openai/codex@0.174.0 && install -d -m 700 -o node -g node /app/.codex
COPY --chown=node:node --from=build /out/ ./
COPY --chown=node:node --from=build /workspace/apps/web/dist/ ./public/

USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
