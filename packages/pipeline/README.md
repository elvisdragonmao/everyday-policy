# `pipeline` — the processing layer

Python package that turns the records the [`crawler`](../crawler) stored into **links, statistics, summaries, search chunks, embeddings, and search itself**. Each stage reads from Postgres and writes back; stages are re-runnable and mostly idempotent, so a stage can be re-run to pick up new data or resume after a failure.

New here? Read [`docs/knowledge-graph.md`](../../docs/knowledge-graph.md) (the tables and edges these stages fill) first.

## Run it

```sh
uv run --project packages/pipeline pipeline <stage> [args]
```

| stage         | does                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------- |
| `link`        | keyword-link sources/policies to the laws they name → `source_law` / `policy_law`                  |
| `chunk`       | slice policies, law articles and sources into `chunk` rows (the search surface)                    |
| `embed`       | fill `chunk.embedding` via the embed sidecar (`--rebuild-index` for a big backfill)                |
| `stats`       | extract statistics from 績效報告 with Gemma, verbatim-quote checked (`--dry-run` to budget)        |
| `summarize`   | write each policy's short/full summary with Gemma, cached by hash (`--force`, `--dry-run`)         |
| `run-pending` | one drain pass of the Gemma stages, for a scheduled runner (fast-fails a 503'd item)               |
| `status`      | print pending counts + oldest-pending age as JSON (`--max-age-hours N` exits 2 on a stale backlog) |
| `search <q>`  | BM25 keyword search; `--hybrid` adds vectors (RRF); `--policy` rolls hits up to policies           |

Typical first run: `crawler …` (load data) → `pipeline link` → `pipeline summarize` → `pipeline chunk` → `pipeline embed` → `pipeline search …`. Keyword `search` needs only Postgres; `--hybrid`/`--policy` and `embed` need the embed sidecar; `stats`/`summarize` need `GOOGLE_AI_STUDIO_KEY` in `.env`.

## Layout

```text
src/pipeline/
  llm.py        the single Gemma gateway (Google AI Studio REST): rate limit (30 req/min, 10K tok/min),
                429/503 back-off retries, JSON extraction. Every LLM call goes through here.
  link.py       keyword law-linking (full law names only). Note: authoritative policy_law also comes
                from the per-agency crawler (crawler/sources/nhi.py), not here — see knowledge-graph.md.
  stats.py      Gemma statistics extraction with the verbatim-quote anti-hallucination check
  summarize.py  Gemma policy summaries, written once per changed policy and cached by input_hash
  chunk.py      text → chunk rows (owner_type + owner_id, polymorphic)
  embed.py      chunk.embedding via the sidecar; HNSW index management
  search.py     keyword_search, hybrid_search, policy_search (per-type retrieval + RRF + rollup)
  status.py     the unattended-ops read-out (pending counts + oldest age)
  run.py        CLI entry point: `pipeline <stage>`
```

## Search, in one paragraph

`keyword_search` is BM25 over `chunk.text` (ParadeDB + Jieba) — no model, no key. `hybrid_search` adds pgvector cosine and fuses the two with reciprocal rank fusion. Both **retrieve per owner type** (`policy`, `source`, `law_article`) before fusing, so policy/source chunks are not crowded out of a single top-k by law articles (~99% of chunks). `policy_search` (`--policy`) rolls chunk hits up to the policy they are evidence for (its own summary chunks + attached sources via `policy_source`), so a match anywhere in a policy's whole document surfaces the policy, not a raw law/source chunk.

## Gemma stages & unattended operation

`stats` and `summarize` call Gemma through `llm.py`. The free tier returns transient 503s, so both derive their backlog from the database and only process what has not landed — re-running is safe and resumes. For a scheduled deploy: `run-pending` drains both each tick (fast-fail, the scheduler is the retry loop) and `status --max-age-hours N` exits non-zero when a backlog stops draining (alerting).

## Test

```sh
uv run --project packages/pipeline pytest
```

Tests **never call Gemma or a live site** — `llm.py` and the embed sidecar are mocked with recorded responses. DB-backed tests run against real ParadeDB (so Jieba/pgvector behaviour is exercised) and roll back; use a **test-only name/id** (e.g. a `-test` source name) so the test does not collide with real data in the shared dev database.
