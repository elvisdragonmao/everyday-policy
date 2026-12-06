# `crawler` — the fetching layer

Python package that **crawls official sources once and stores the raw bytes plus the records parsed from them** (`raw_document`, `source`, `policy`, `statistic`, `policy_event`, `keyword`, and the link tables). It is the first half of the pipeline; processing (linking, summaries, chunks, embeddings, search) lives in the sibling `pipeline` package. The two meet only at Postgres.

This stack ships the **harness** — the shared plumbing and the source registry — not the per-source loaders. See the data-collection plan (`../../Data Collection & Storage Plan for Policy Page Generation.md`), the per-source `../../crawl-data-plan.md`, the workflow `../../docs/workflow.md`, and the schema `../../docs/db-schema.md`.

## Run it

```sh
uv run --project packages/crawler crawler              # dry-run: no request, no writes
uv run --project packages/crawler crawler --dry-run    # the same, explicitly
uv run --project packages/crawler crawler --list       # registered source names (none yet)
uv run --project packages/crawler crawler <source>     # run a source (needs a migrated database)
```

Connection settings come from the repo `.env` (same `PGHOST`/`PGPORT`/`POSTGRES_PASSWORD` as `pnpm db:migrate`); the schema must already be migrated (`pnpm db:migrate`). The homepage "試跑爬蟲" button and `pnpm crawl:dry-run` hit the dry-run path, which needs no database.

## Layout

```text
src/crawler/
  http.py        the ONLY code that touches the network: browser headers, ≤1 req/s/host, retries,
                 logs every non-200. Government sites 403 a bare request — send the full header set.
  raw.py         save_raw_document(): content hash + one raw_document row. Parsers read it, never the net.
  html.py        extract_text() / to_markdown() from a declared content container (include-only)
  clean.py       enumerated_markdown(): rebuild an unbroken run (EY 內容) into Markdown (洗成 Markdown)
  keywords.py    from_html(html, selector) / from_pdf(data): emphasis runs as keywords (抓粗體)
  pdf.py         to_markdown() (PyMuPDF4LLM: headings/lists/GFM tables, OCR off) + extract_text()
  dates.py       ROC date conversion (中華民國115年11月27日 → 2026-11-27)
  db.py          connect() + .env loading (shared with pipeline)
  entities.py    idempotent upserts for policy/source/statistic/policy_event/keyword + links
  browser.py     headless-browser fetch for Cloudflare-gated pages (NDC only; the 'browser' extra)
  run.py         CLI entry point; dispatches a source name through the registry
  sources/
    base.py        the source registry + the run(conn, client, **opts) -> counts contract
    registered.py  imports every source so it self-registers (one line per source)
    report.py      shared: store a PDF as a source + bold keywords (+ optional event/policy link)
    hccg.py / ey_opendata.py   shared parse/fetch helpers for a site family (register nothing)
    <source>.py    one module per source
```

## Adding a source

Every source is one module under `sources/` that exposes a single entry point and registers it:

```python
from crawler.sources import base

# Open to see the data source (every source declares these three):
WEBSITE_URL = "https://www.ey.gov.tw/Page/2124AB8A95F79A75"  # the human-viewable gov page
LIST_URL = "https://www.ey.gov.tw/NewOpenData/json/34"  # the API/dataset endpoint we fetch
EXAMPLE_URL = "https://www.ey.gov.tw/Page/.../<id>"  # one representative item

@base.source("ey-policies")
def run(conn, client, **opts) -> dict[str, int]:
    # fetch with `client` (http.py), save raw_document(s) with raw.save_raw_document,
    # parse, upsert entities + links; return per-run counts for the CLI/log.
    ...
```

Then add `from crawler.sources import ey_policies  # noqa: F401` to `registered.py`. That's it — no edit to `run.py`. `run.py` opens one connection + `HttpClient`, calls your `run`, and commits once on success.

## Sources

Each writes `raw_document` first, then entities via `entities.py` (`report.py` for PDF sources). Of 爬法案, only 全國法規資料庫 (A1) is loaded; the other 爬法案 sources and 爬社群 Threads are out of scope for this stack (see the data-collection plan).

| name             | source                              | 爬取資訊   | fills                |
| ---------------- | ----------------------------------- | ---------- | -------------------- |
| `ey-policies`    | 行政院重要政策 (dataset 34)         | 爬公共政策 | policy, source       |
| `ey-resolutions` | 行政院院會議案 (dataset 40)         | 爬公共政策 | source, policy_event |
| `hccg-plans`     | 新竹市施政計畫                      | 爬公共政策 | policy, source       |
| `ndc-plans`      | 國家施政計畫 (NDC, browser)         | 爬公共政策 | policy, source       |
| `ey-reports`     | 行政院施政方針與報告 (dataset 98)   | 爬施政報告 | source, policy_event |
| `mof-perf`       | 財政部施政績效報告                  | 爬施政報告 | source               |
| `dgbas-perf`     | 主計總處施政績效報告                | 爬施政報告 | source               |
| `dgpa-perf`      | 人事行政總處施政績效報告            | 爬施政報告 | source               |
| `hccg-perf`      | 新竹市施政績效報告                  | 爬施政報告 | source               |
| `hccg-opendata`  | 新竹市公開資料 API                  | 爬資料     | statistic            |
| `central-stats`  | 中央統計 (主計總處 via data.gov.tw) | 爬資料     | source, statistic    |
| `moj-law`        | 全國法規資料庫 憲法・法律 (API ZIP) | 爬法案     | law, law_article     |
| `moj-order`      | 全國法規資料庫 命令 (API ZIP)       | 爬法案     | law, law_article     |

Every module declares `WEBSITE_URL` / `LIST_URL` / `EXAMPLE_URL` so the raw data is one click away. `statistic` rows from report prose are a later Gemma pipeline stage, not the crawler.

**Browser (NDC only).** `ndc-plans` needs a headless browser for the Cloudflare-gated pages: `uv sync --extra browser && uv run playwright install chromium`.

## Rules (enforced by review, some by tests)

- **Only `http.py` touches the network** — except NDC (B4), which is Cloudflare-gated and uses the headless browser in `browser.py` (the `browser` extra); its plan files still go through `http.py`. Parsers read `raw_document`; a parser fix never re-downloads.
- **Save the raw bytes before parsing** (`save_raw_document`) — content hash dedupes re-fetches.
- **Dates** go through `dates.py`; **text stays Traditional Chinese**.
- **HTML extraction is include-only**: a source declares its content container's CSS selector and `html.extract_text` / `keywords.from_html` scope to it, so nav and sidebars are never harvested. PDF emphasis is bold only (`keywords.from_pdf`, via font flags/name) — PDF has no underline text attribute, so underline is not detected there.
- **Every link row records `found_by`** (`keyword` | `similarity` | `llm` | `manual`) so wrong links are traceable.
- **Only policy-listing sources create `policy` rows** (行政院重要政策, 施政計畫, per-agency hubs). Reports and notices become `source`; otherwise every document turns into its own "policy".

## Test

```sh
uv run --project packages/crawler pytest
```

Harness tests (`http`, `dates`, `html`, `keywords`, the registry) use mocked transports and pure functions — **never the network**. DB-backed tests (`raw`) share one database with dev, so the `conn` fixture in `tests/conftest.py` TRUNCATEs the content tables inside each test's rolled-back transaction (a clean slate that restores real rows on teardown) and **skips** when no database is reachable.
