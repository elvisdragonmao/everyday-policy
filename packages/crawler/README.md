# `crawler` — the fetching layer

Python package that **crawls official sources once and stores the raw bytes plus the records parsed from them** (`raw_document`, `source`, `law`, `policy`, `statistic`, `policy_event`, and the link tables). It is the first half of the pipeline; processing (linking, summaries, chunks, embeddings, search) lives in the sibling [`pipeline`](../pipeline) package. The two meet only at Postgres.

New here? Read [`docs/crawler-architecture.md`](../../docs/crawler-architecture.md) (per-agency framework) and [`docs/knowledge-graph.md`](../../docs/knowledge-graph.md) (what the tables mean).

## Run it

```sh
uv run --project packages/crawler crawler <source>      # e.g. moj-law, ey-policies, nhi, pilots
uv run --project packages/crawler crawler --dry-run     # no request, no writes
uv run --project packages/crawler crawler gazette --file 115-11-27.zip   # file-based source
```

Connection settings come from the repo `.env` (same `PGHOST`/`PGPORT`/`POSTGRES_PASSWORD` as `pnpm db:migrate`); the schema must already be migrated. An unknown source name prints the known ones.

## Layout

```text
src/crawler/
  http.py        the ONLY code that touches the network: browser headers, ≤1 req/s/host, retries,
                 logs every non-200. Government sites 403 a bare request — send the full header set.
  raw.py         save_raw_document(): content hash + one raw_document row. Parsers read it, never the net.
  html.py        extract_text(): visible text from an HTML page (shared content-only fallback)
  pdf.py         PDF text extraction (PyMuPDF)
  dates.py       ROC date conversion (中華民國115年11月27日 → 2026-11-27)
  db.py          connect() + .env loading (shared with pipeline)
  run.py         CLI entry point; dispatches a source name through the registry
  sources/
    base.py        the source registry + the run(conn, client, **opts) -> counts contract
    registered.py  imports every source so it self-registers (one line per source)
    <source>.py    one module per source (moj_law, gazette, ly_bills, dgbas_stats, ey_policies,
                   perf_reports, pilots, nhi, …)
```

## Adding a source

Every source is one module under `sources/` that exposes a single entry point and registers it:

```python
from crawler.sources import base

def run(conn, client, **opts) -> dict[str, int]:
    # fetch with `client` (http.py), save raw_document(s) with raw.save_raw_document,
    # parse, upsert entities + links; return per-run counts for the CLI/log.
    ...

base.register("my-source", run)   # or @base.source("my-source") on the function
```

Then add `from crawler.sources import my_source  # noqa: F401` to `registered.py`. That's it — no edit to `run.py`. `run.py` opens one connection + `HttpClient`, calls your `run`, and commits once on success. See [`sources/nhi.py`](src/crawler/sources/nhi.py) for a per-agency parser that also harvests authoritative `policy_law` links, or [`sources/pilots.py`](src/crawler/sources/pilots.py) for the data-driven (curated-URL) pattern.

## Rules (enforced by review, some by tests)

- **Only `http.py` touches the network.** Parsers read `raw_document`; a parser fix never re-downloads.
- **Save the raw bytes before parsing** (`save_raw_document`) — content hash dedupes re-fetches.
- **Dates** go through `dates.py`; **text stays Traditional Chinese**.
- **Every link row records `found_by`** (`keyword` | `llm` | `manual`) so wrong links are traceable.
- **Only policy-listing sources create `policy` rows** (行政院重要政策, 施政計畫, the pilots, per-agency hubs). 公報 notices, bills and reports become `source`; laws become `law`. Otherwise every document turns into its own "policy".

## Test

```sh
uv run --project packages/crawler pytest
```

Parser tests read `tests/fixtures/` only — **never the network or Gemma**. DB-backed tests share one database with dev, so the `conn` fixture in [`tests/conftest.py`](tests/conftest.py) TRUNCATEs the content tables inside each test's rolled-back transaction (a clean slate that restores real rows on teardown). A test that needs reference rows inserts them itself; use a test-only name/id to avoid colliding with real data.
