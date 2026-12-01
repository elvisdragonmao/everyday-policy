# The crawler + pipeline image: runs `crawler <source>` and `pipeline <stage>` (crawl, link, chunk,
# embed, summarize, run-pending, status). Dokploy Scheduled Tasks run these commands inside this
# container (see docs/deployment.md). Build context is the repo root — the pipeline project depends
# on the crawler project via a path source, so both package trees must be present.
FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PGHOST=db

WORKDIR /app

# crawler first (pipeline installs it editable via `[tool.uv.sources] crawler = { path = ../crawler }`).
# Copy only manifests + source, never the local .venv / tests / caches.
COPY packages/crawler/pyproject.toml ./packages/crawler/
COPY packages/crawler/src ./packages/crawler/src
COPY packages/pipeline/pyproject.toml packages/pipeline/uv.lock ./packages/pipeline/
COPY packages/pipeline/src ./packages/pipeline/src

WORKDIR /app/packages/pipeline
# pipeline's lockfile resolves crawler and all transitive deps (httpx, bs4, lxml, pymupdf, psycopg).
RUN uv sync --frozen

# Stay up and idle; Dokploy Scheduled Tasks exec `uv run crawler …` / `uv run pipeline …` in here.
CMD ["sleep", "infinity"]
