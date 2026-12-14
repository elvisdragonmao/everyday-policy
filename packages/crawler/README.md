# `crawler` — the fetching layer

Python package that **crawls official sources once and stores the raw bytes plus the records parsed from them** (`raw_document`, `source`, `policy`, `statistic`, `policy_event`, `keyword`, and the link tables). It is the first half of the pipeline; processing (linking, summaries, chunks, embeddings, search) lives in the sibling `pipeline` package. The two meet only at Postgres.

This stack ships the **harness** — the shared plumbing and the source registry — not the per-source loaders. See the data-collection plan (`../../Data Collection & Storage Plan for Policy Page Generation.md`), the per-source `../../crawl-data-plan.md`, the workflow `../../docs/workflow.md`, and the schema `../../docs/db-schema.md`.

## Run it

```sh
uv run --project packages/crawler crawler              # dry-run: no request, no writes
uv run --project packages/crawler crawler --dry-run    # the same, explicitly
uv run --project packages/crawler crawler --list       # registered source names (none yet)
uv run --project packages/crawler crawler <source>     # run a source (needs a migrated database)
uv run --project packages/crawler crawler threads --limit 5       # search policy titles on Threads (--policy ID ... for specific ones)
uv run --project packages/crawler crawler setn                     # 三立新聞網 stories from the last ~3 days (--since YYYY-MM-DD to backfill)
uv run --project packages/crawler crawler pts                      # 公視新聞網 stories, the same way
uv run --project packages/crawler crawler remedies                 # load the curated remedy catalog (needs moj-law first)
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
  browser.py     headless-browser fetch: Cloudflare-gated pages (NDC) and client-rendered JSON (Threads)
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

Each writes `raw_document` first, then entities via `entities.py` (`report.py` for PDF sources). Of 爬法案, only 全國法規資料庫 (A1) is loaded; the other 爬法案 sources are out of scope for this stack (see the data-collection plan).

| name             | source                                        | 爬取資訊       | fills                             |
| ---------------- | --------------------------------------------- | -------------- | --------------------------------- |
| `ey-policies`    | 行政院重要政策 (dataset 34)                   | 爬公共政策     | policy, source                    |
| `ey-resolutions` | 行政院院會議案 (dataset 40)                   | 爬公共政策     | source, policy_event              |
| `hccg-plans`     | 新竹市施政計畫                                | 爬公共政策     | policy, source                    |
| `ndc-plans`      | 國家施政計畫 (NDC, browser)                   | 爬公共政策     | policy, source                    |
| `ey-reports`     | 行政院施政方針與報告 (dataset 98)             | 爬施政報告     | source, policy_event              |
| `mof-perf`       | 財政部施政績效報告                            | 爬施政報告     | source                            |
| `dgbas-perf`     | 主計總處施政績效報告                          | 爬施政報告     | source                            |
| `dgpa-perf`      | 人事行政總處施政績效報告                      | 爬施政報告     | source                            |
| `hccg-perf`      | 新竹市施政績效報告                            | 爬施政報告     | source                            |
| `hccg-opendata`  | 新竹市公開資料 API                            | 爬資料         | statistic                         |
| `central-stats`  | 中央統計 (主計總處 via data.gov.tw)           | 爬資料         | source, statistic                 |
| `moj-law`        | 全國法規資料庫 憲法・法律 (API ZIP)           | 爬法案         | law, law_article                  |
| `moj-order`      | 全國法規資料庫 命令 (API ZIP)                 | 爬法案         | law, law_article                  |
| `threads`        | Threads 貼文與留言（需登入）                  | 爬社群 Threads | source (is_official = false)      |
| `setn`           | 三立新聞網 社會・生活・財經・健康・房產       | 人生慘局卡     | source (is_official = false)      |
| `pts`            | 公視新聞網 社會・生活・社福人權・環境（中文） | 人生慘局卡     | source (is_official = false)      |
| `remedies`       | 救濟管道清單（人工整理的檔案）                | 人生慘局卡     | policy, policy_remedy, policy_law |

Every module declares `WEBSITE_URL` / `LIST_URL` / `EXAMPLE_URL` so the raw data is one click away. `statistic` rows from report prose are a later Gemma pipeline stage, not the crawler.

**Browser (NDC, Threads).** `ndc-plans` (Cloudflare-gated pages) and `threads` (client-rendered posts) need a headless browser: `uv sync --extra browser && uv run playwright install chromium`.

**Threads.** For each policy not searched yet (or `--policy ID ...`, at most `--limit N`), its title is searched on Threads; the top 20 posts and, for each post, its 20 most-liked comments (留言) are stored, each as its own `source` row (`is_official = false`) linked to the policy by `policy_source` (`found_by = 'keyword'`). The body is the Markdown raw text; 板 (topic tag), author, the title searched, metrics and, for a comment, `root_post_id` go in `source.meta`. The run commits after each policy, so it can be stopped and resumed; logged in, one policy takes about 10 minutes. **It needs a login in practice:** logged out, full policy titles return no posts and post pages show no comments.

**三立新聞網 (`setn`).** News stories are the real-life situations behind 人生慘局卡; the cards themselves are screened and written in the API (`pnpm policy cards`, see `apps/api/prompts/README.md`). A run reads the section sitemaps, which list about the last three days, and stores each new story once as a `source` (`is_official = false`, `external_id` = the news ID, headline in `summary`, section, keywords and author in `meta`). robots.txt disallows the site search, and the sitemaps reach back only three days, so `--since YYYY-MM-DD` walks article IDs down from the newest instead: about 1,100 IDs a day across every section, roughly 20 minutes per day of backfill. `--limit N` caps the stories stored; the run commits every 20, so it can be stopped and resumed. The raw copy is the JSON-LD plus the `#newsContent` HTML, not the whole page. News text is copyrighted: the app shows only the headline, date and a link back.

**公視新聞網 (`pts`).** Stored the same way as `setn` (shared code in `sources/news.py`). Its Google News sitemap lists the newest 100 stories, about three days. Article IDs grow by about 110 a day, but only about a third are stories (the rest answer 404). 公視 rate-limits: at one request a second it answered 429 after about 280 requests, so 公視 article requests wait two more seconds each (about six minutes per day of `--since` backfill). On any 429 or 403 a news run stops at once, keeps what it stored and reports `refused: 1`; run it again later. 公視 also publishes in Indonesian, Vietnamese and other languages under the same sections; those are skipped by their JSON-LD `inLanguage`. Yahoo奇摩新聞 is not crawled: its robots.txt disallows ClaudeBot, GPTBot, Scrapy and other AI and scraper agents.

**Remedies (`remedies`).** `src/crawler/data/remedies.json` lists the practical remedies (consumer complaints, labour mediation, unemployment benefit, …) that the back of a card points to. Each becomes a `policy` (`measure_type = '救濟管道'`) with `policy_law` links to the exact articles it rests on and its channel in `policy_remedy`. Every cited law and article must already be in the database (`moj-law`); otherwise the run stops before writing. Only official URLs that were opened and checked go in `url`. Edit the file and rerun to update.

**Threads login.** Run `uv run --project packages/crawler threads-login` from the repo root: a visible browser opens at the Threads login page, you log in by hand (the code never sees the password), finish any follow-up in that window (approving the login on another device, joining Threads with 使用 Meta 帳號加入), then close it, and the session is saved to `.auth/threads.json` (git- and Docker-ignored, owner-only; override with `THREADS_AUTH`). While that file exists every `threads` run is logged in. Use a secondary account, since automated use can get it restricted; delete the file to crawl logged out again, and rerun `threads-login` when the session expires. Threads' terms forbid automated collection and its internal JSON changes without notice: keep runs small and infrequent.

## Rules (enforced by review, some by tests)

- **Only `http.py` touches the network** — except NDC (B4), which is Cloudflare-gated, and Threads, which renders client-side; both use the headless browser in `browser.py` (the `browser` extra). NDC's plan files still go through `http.py`. Parsers read `raw_document`; a parser fix never re-downloads.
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
