# Deploying to Dokploy

The stack deploys as a Docker Compose app. Dokploy runs `docker compose up` — there is **no manual `docker exec`** — so the one-off and recurring data work runs as **Dokploy Scheduled Tasks** against the idle `pipeline` service, and migrations run as a one-shot service the app waits for.

## Services (`compose.yaml`)

| service    | image                    | role                                                             |
| ---------- | ------------------------ | ---------------------------------------------------------------- |
| `db`       | ParadeDB (pinned)        | Postgres with `pg_search` (BM25/Jieba) + `pgvector`              |
| `migrate`  | app build stage          | one-shot: `pnpm db:migrate up`, then exits; the app waits for it |
| `embed`    | `packages/embed-service` | Qwen3 sidecar, `POST /embed`; weights baked into the image       |
| `app`      | root `Dockerfile`        | TS API + web; serves `/api/search` and the UI                    |
| `pipeline` | `packages/pipeline`      | **idle** crawler+pipeline container; Scheduled Tasks run here    |

Deploy order is enforced by `depends_on`: `db` healthy → `migrate` completes → `app` serves; `embed` starts in parallel (the app does not wait for the model to finish loading — keyword search works immediately and hybrid/policy degrade until the sidecar is ready).

## Secrets (Dokploy → Environment)

- `POSTGRES_PASSWORD` — required (db, migrate, app, pipeline).
- `GOOGLE_AI_STUDIO_KEY` — only for the `summarize` / `stats` stages; everything else (crawl, link, chunk, embed, all search) works without it.

## Data: Dokploy Scheduled Tasks

Create these in Dokploy (**Schedules**), each targeting the **`pipeline`** service. The commands run inside its container (working dir `/app/packages/pipeline`), where `uv run crawler …` and `uv run pipeline …` are available.

### 1. Initial populate — run once (the "Run now" button), then keep as a weekly refresh

```sh
uv run crawler moj-law && uv run crawler moj-order \
  && uv run crawler ey-policies && uv run crawler pilots && uv run crawler nhi \
  && uv run crawler perf-reports && uv run crawler dgbas-stats \
  && uv run pipeline link && uv run pipeline chunk && uv run pipeline embed
```

This crawls the sources, links laws, slices chunks and builds the vector index. **Keyword search is live as soon as `chunk` finishes; hybrid/policy once `embed` finishes** (and the `embed` sidecar is up). The loaders are idempotent, so the weekly run only picks up what changed — but it does re-fetch the sources, so schedule it modestly (e.g. weekly), not hourly.

### 2. Gemma drain — hourly

```sh
uv run pipeline run-pending
```

`summarize` and `stats` call Gemma, whose free tier returns transient 503s. `run-pending` does one drain pass of both and fast-fails a 503'd item, leaving it for the next hour — the schedule is the retry loop. Needs `GOOGLE_AI_STUDIO_KEY`. After summaries land, a later `pipeline chunk` + `embed` (the weekly task, or a one-off run) makes the new policy text searchable.

### 3. Backlog alert — optional, e.g. every 6 hours

```sh
uv run pipeline status --max-age-hours 24
```

Prints pending counts + oldest-pending age as JSON and **exits 2** if a backlog has outlived 24h, so Dokploy marks the task failed and you get notified that the drain has stalled.

## First deploy, end to end

1. Set the two secrets, deploy the stack. `migrate` applies the schema; `app` comes up serving an empty search; `embed` loads the model (~1–3 min, baked-in weights, no download).
2. Run Scheduled Task **#1** ("Run now"). When `chunk` finishes, keyword search returns results; when `embed` finishes, 混合/政策 modes work.
3. Enable Scheduled Tasks **#1** (weekly), **#2** (hourly), and optionally **#3**.

## Notes

- The `embed` image carries CPU-only torch (the deploy box has no GPU) plus the baked-in model weights (~1.2GB) — so it is dominated by the weights, not CUDA libraries. The `pipeline` image is modest (crawler/pipeline deps, no torch), and the `app` image is a slim Node runtime.
- `pipeline embed` reaches the sidecar at `http://embed:8000` (the `EMBED_ENDPOINT` env on the `pipeline` service) over the internal compose network.
