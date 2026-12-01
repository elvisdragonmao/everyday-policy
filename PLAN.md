# Technical Implementation Plan

This is the engineering companion to **Data Collection & Storage Plan for Policy Page Generation.md** (the "high-level plan"). The high-level plan decides _what_ we collect and store and _why_; this document decides _how_ it gets built in **this** repository, names the concrete libraries and file paths, and surfaces the decisions still open.

Read the high-level plan first.

---

## Progress checklist

Build-order tasks (§10). Stack of PRs on `pipeline/*` branches; keyword + hybrid search work end to end on the real corpus.

- [x] **1 — DB + migrations + Jieba BM25 index + `vector(1024)`** (PR #1)
- [x] **2 — `http.py` + `dates.py`** (PR #2)
- [x] **3 — 全國法規 loader** → `law` / `law_article` (PR #3)
- [x] **4 — 公報 loader** → `raw_document` / `source` / `policy_event` (PR #5)
- [x] **5 — pilot sources** (nhi, hccg) → `policy` / `source` / `policy_source` (PR #6)
- [x] **6 — 立法院 dataset 20** bills → `source` + status `policy_event` (PR #7)
- [x] **7 — Task-7 loaders**
  - [x] 行政院重要政策 (policy-listing crawler) → `policy` (PR #9)
  - [x] 主計總處 statistics → `statistic` (PR #10)
  - [x] 績效報告 PDFs (PyMuPDF) → `source` (PR #11)
- [x] **8 — keyword law-linking** (`link.py`) → `source_law` / `policy_law` (PR #8)
- [x] **9 — statistics extraction with Gemma** (`stats.py` + `llm.py` gateway) + verbatim-quote check (PR #15)
- [x] **10 — summaries · chunking · embeddings · hybrid search**
  - [x] chunking (`chunk.py`) (PR #12)
  - [x] embedding sidecar + `pipeline embed` (PR #13)
  - [x] hybrid search BM25 + vector + RRF (PR #14)
  - [x] summaries (`summarize.py`, Gemma, cached by `input_hash`) (PR #16)
- [ ] **11 — remaining 新竹市 sources**
- [ ] **12 — coverage report (one SQL command)** + stale source-URL liveness check
- [ ] **13 — `/api/search` + `/api/generate` + UI** (search half is key-free; `/generate` needs Gemma)

Infra / fixes done along the way: compose publishes the db port (PR #1); Python side reads `.env` (PR #3); embed sidecar loads the model at startup; `pipeline embed` commits per batch and has `--rebuild-index`.

Known follow-ups (not yet scheduled):

- [ ] **Policy-oriented search** — map chunk hits back to the policy that links them (`policy_law` / `policy_source`) and return policies, not raw law/source chunks (retrieval core of Task 13). Today search returns mostly law articles because they are ~99.7% of chunks and policies have no chunks yet.
- [ ] Chunk each policy's `name` + `plain_keywords` so policies are matchable before summaries exist.
- [ ] Qwen3 query-instruction prompt (query vs document) for better retrieval.
- [ ] Try another embedding model. Qwen3-Embedding-0.6B shows low contrast on our corpus — related and loosely-related terms both land in ~0.46–0.80 cosine, so the right chunk is poorly separated from ~48k law chunks. **BGE-M3** (BAAI, multilingual, strong on Chinese, 1024-dim like Qwen3 so the `vector(1024)` column is unchanged; also offers multi-vector/ColBERT + sparse modes) is a good candidate to benchmark against the week-2 retrieval test set before committing.
- [ ] 公報 daily-download token flow (loader currently takes `--file`).
- [ ] embed-service Dockerfile + compose entry for deployment.
- [ ] Settle Jieba vs `chinese_compatible` on the real corpus (open decision #1).
- [ ] Local / page-less policy discovery (revisit after the pipeline is complete; see open decision #2).

### Known problems (important follow-ups)

These are not scheduling gaps but observed quality defects in the retrieval path, several of them surfaced by a single off-topic probe — `便當油有毒嗎` ("is bento oil poisonous?") returning `新竹先導公車` (a pilot-bus policy) with every hit scoring an identical `0.016`.

- [ ] **Retrieval has no relevance floor; off-topic queries return flat noise.** Reciprocal rank fusion scores a chunk `1/(k + rank + 1)` (`k=60`), so a chunk that is rank-0 of a _single_ ranked list scores `1/61 ≈ 0.016` — the floor — regardless of how good the match is. Per-type retrieval guarantees each owner type contributes its nearest chunk _however far away it is_, and RRF sees only rank, not cosine distance, so a query with no real answer fills a page, every row at the `0.016` floor, with unrelated items (先導公車) looking like ranked results. **Partial mitigation shipped** (`drop_rrf_floor` in search.py / `dropRrfFloor` in search.ts): fused results stuck at the floor — i.e. found by only one list, with no BM25⊕vector agreement — are dropped, so `便當油有毒嗎` collapses from ~81 rows to the 1 corroborated law and off-topic types contribute nothing. The guard is that a natural-language query can legitimately leave its _whole_ set at the floor (BM25 tokenizes the sentence and matches different chunks than the vector — `我爸退休還要繳健保` has **0** above-floor hits), so when nothing clears the floor we keep everything rather than return an empty page. That guard is the tell that the fix is incomplete: an all-floor page is still flat and arbitrarily ordered (ties at `0.016`), because the underlying cause is low embedding contrast — Qwen3-Embedding-0.6B puts related and loosely-related chunks both in ~0.46–0.80 cosine, so BM25 and the vector rarely corroborate. The real fixes are a higher-contrast embedding model (see the BGE-M3 follow-up above) and a query-instruction prompt, plus **showing a legible relevance tag (強/中/弱) instead of the raw RRF float** so a weak page reads as weak rather than as ten equally-confident results.
- [ ] **Fetched data gets no cleaning stage; non-article content pollutes embeddings and attribution.** There is no cleaning pass between fetch and store: `html.extract_text` only drops `script/style/head`-type tags and collapses blank lines (PDF extraction does even less), so whatever else is on the page is stored verbatim. The 先導公車 source chunk that matched `便當油` contains an unrelated food-delivery complaint, a salmon recipe, and external-link teasers — none of it the article. Policy summaries likewise embed footer/nav text (`消費者保護食品安全能源及減碳…廉政園地`), which is why `韌性防疫安全網` surfaces for `食品安全`: the match is on the site's menu bar, not the content. We need a cleaning stage that (a) extracts the article body and strips chrome — nav, footer, related-link rails, "more stories" feeds, promo blocks — and (b) normalizes the text that remains: collapse runs of whitespace, fold full-width/half-width and other Unicode variants, drop boilerplate that repeats across pages of the same site, and fix mojibake/encoding artifacts. This subsumes the earlier "`html.extract_text` should strip nav/footer" item and is the only real fix for the 先導公車 case, which the floor-drop above cannot clean up: in policy mode there is no corroborated food _policy_, so the food query stays all-floor and the guard keeps 先導公車. The food text is genuinely near the query — it just should never have been stored as a bus-policy source.
- [ ] **Chunking is structure-blind and the store throws structure away.** `chunk.split_text` packs text into 300–500-char pieces on sentence/line breaks — it treats every source as one undifferentiated string, so a chunk boundary falls wherever the character budget runs out, mid-idea. But most government and news pages are **already structured** (headings, paragraphs, bullet / numbered lists, tables, and inline emphasis — bold, underline, highlight), and that structure is the natural chunk unit: a paragraph or a list item is a self-contained thought, a far better retrieval granule than an arbitrary cut. Two coupled improvements: (a) **chunk on the document's own boundaries** — one paragraph or one list item per chunk (merging only tiny ones) instead of a fixed window; (b) **store a richer structured entry** instead of flat `raw_text` — keep headings, list nesting, and inline emphasis (bold/underline/highlight) as markup or fields, so both retrieval (e.g. weight headings and emphasized terms) and the generated policy page can use the original structure rather than reconstructing it. This depends on the cleaning stage above, since reliable structure only exists in the article body, not the chrome; today both `extract_text` and chunking flatten it all to plain text and discard it.

---

## 0. Architecture decision: hybrid TypeScript + Python

The high-level plan's "Decisions at a glance" says the stack is **React, FastAPI, PostgreSQL** and its layout is Python. The repository as scaffolded is **TypeScript** — Fastify, pnpm workspace, a TS crawler package, Zod contracts, React/Vite, deployed via Dokploy on `postgres:17-bookworm`. The two disagree, so we assessed which fits the data pipeline and chose a split rather than either extreme.

**Decision: keep TypeScript for the web + serving app; build the crawler, pipeline and embeddings in Python. They meet at Postgres.**

Why, assessed on simplicity, flexibility and ability for the crawl→parse→extract→embed work:

- **Ability.** The core sources are HTML _and_ PDF (公報 daily PDFs, 績效報告, 行政院進行中法案). Python's PDF extraction (PyMuPDF / pdfplumber) is materially stronger than Node's (`unpdf`/`pdfjs`); BeautifulSoup/lxml handle messy government HTML at least as well as `cheerio`. The embedding model (Qwen3-Embedding-0.6B) is PyTorch and has no first-class TS runtime.
- **Flexibility.** Parsers, PDF libraries, the embedding model and data wrangling (pandas for the
  主計總處 time-series) all swap freely in Python.
- **Simplicity.** A Python embedding **sidecar is required regardless** (see §6), so "pure TS" does not actually give us one language — it bolts Python on anyway. "Pure Python" would mean re-scaffolding and re-deploying a web/API that already works. The split keeps each language on what it is best at, and the seam is **Postgres** — the plan already runs the first-round crawl from CLIs, not through the API, so the pipeline and the app never need to share a runtime.

What stays TypeScript: `apps/web`, `apps/api` (thin serving layer: `/search`, `/policy`, `/generate`), and `packages/contracts` (Zod). What becomes Python: all crawling, parsing, extraction, summarization, chunking and embedding, plus a small embed service the API calls at query time.

Cost we accept: two toolchains and two test runners (Vitest for TS, pytest for Python) and a second container in `compose.yaml`. Given the sidecar was already a given, the marginal cost of the whole pipeline being Python is small.

If the team would rather go **pure TypeScript** (accept weaker PDF handling) or **pure Python** (re-scaffold the app), say so — §11 keeps both as live alternatives. Everything below assumes the hybrid.

The high-level plan also marks several tables as "proposed" (`law_article`, `policy_event`, `chunk`, `generated_page`, `opinion`, link tables). The plan says to build them; this plan does, and flags them in §11 so the team can object before week 1.

---

## 1. Target repository layout

New paths in **bold**. The TS app keeps the existing monorepo. The Python side is **two** packages — `crawler` (fetching) and `pipeline` (processing) — matching the high-level plan's own split, plus the embed sidecar. Each is a `pyproject.toml` package with no `package.json`, so pnpm (which globs `packages/*` but only adopts dirs with a `package.json`) ignores them; no workspace collision.

```text
apps/                         TypeScript — unchanged scaffold, new routes added
  web/src/features/           React screens 05 / 05.5 / 06 / 07
  api/src/
    db/pool.ts                exists
    features/health/          exists
    features/crawler/         exists (dry-run button) — see note below
    **features/search/**      POST /api/search       → top 3 policies
    **features/policy/**      GET  /api/policy/:id
    **features/generate/**    POST /api/generate     → cache-or-generate page JSON + cited ids
packages/
  contracts/src/              Zod schemas shared web↔api (exists); add search/policy/generate shapes
  **crawler/**                Python — FETCHING (pyproject.toml, src layout, pytest)
    src/crawler/
      http.py                 shared client: browser UA, per-host 1 req/s, retries, logs non-200
      dates.py                ROC date conversion (中華民國115年11月27日 → 2026-11-27)
      raw.py                  save_raw_document(): url, content_hash, mime, raw_json/raw_text
      sources/                one module per source: fetch() saves raw_document, parse() returns records
        moj_law.py  ey_policy.py  gazette.py  ly_bills.py  dgbas_stats.py  nhi.py  hccg.py
      run.py                  CLI: `python -m crawler.run <source>`
  **pipeline/**               Python — PROCESSING (pyproject.toml, src layout, pytest)
    src/pipeline/
      link.py  stats.py  summarize.py  chunk.py  embed.py  llm.py  search.py
      run.py                  CLI: `python -m pipeline.run <stage>`
  **embed-service/**          Python — tiny FastAPI/Flask: loads Qwen3 once, POST /embed → vector(1024)
**db/**                       migrations/NNNN_*.sql applied in order + a runner
  migrations/
tests/fixtures/               saved ZIPs / pages / API JSON per source — tests never hit the network
compose.yaml                  db (ParadeDB) + app (TS) + **embed** (Python) services
```

The existing `packages/crawler` is a **TypeScript stub** whose only job is the homepage "試跑爬蟲" dry-run (`POST /api/crawler/dry-run`). We retire it and reclaim the `crawler/` name for the Python package; the dry-run button becomes a trivial inline handler in `features/crawler` or is dropped — decided in Task 1. `pnpm crawl:dry-run` is removed or re-pointed at the Python CLI.

Communication: `crawler` and `pipeline` both write to Postgres (sharing a thin DB helper); `pipeline.embed` and the TS API both call **embed-service** over HTTP; the API also reads Postgres and calls Gemma over its REST API. No shared process or memory between TS and Python — only Postgres rows and two HTTP endpoints.

---

## 2. Database: image, extensions, migrations

**Image.** Swap `postgres:17-bookworm` in `compose.yaml` for ParadeDB (ships `pg_search` for BM25, bundles `pgvector`):

```yaml
db:
  image: paradedb/paradedb:0.27.1-pg17@sha256:8e5483653e2af1b904428dd025e4ac9564c01a4e10d3af196e73537f8cb94c3f
```

Pinned to **ParadeDB v0.27.1** (released 2026-11-24), PostgreSQL 17 variant — the latest release at the time of writing. The digest is included so Dokploy rebuilds are byte-for-byte reproducible even if the `0.27.1-pg17` tag is ever re-pushed; bump both together when upgrading. Keep the existing env, `postgres_data` volume and healthcheck.

**Extensions.** First migration: `CREATE EXTENSION IF NOT EXISTS pg_search;` and `CREATE EXTENSION IF NOT EXISTS vector;`.

**Migrations — `node-pg-migrate`, raw SQL, applied in order.** The schema must contain ParadeDB-specific DDL (Jieba, HNSW) written verbatim, so no ORM. **`node-pg-migrate`** owns migrations on the TS side: `.sql` migration files in `db/migrations/` (so pipeline devs write plain SQL regardless of the runtime), applied by a root `pnpm db:migrate` script against the existing `pg` connection config, with an applied-migrations table, advisory locking and up/down.

Why TS and not a Python migrator: in production the only service Dokploy deploys is the TS `app` container, and it is what must have the schema ready. Running migrations from that same container needs **no extra runtime** on the deploy path; a Python migrator would force Python into the app image or a separate deploy job for no gain, since the `.sql` files are language- neutral. One owner — migrations are never split across both stacks. The Python pytest DB fixtures set up their test schema by invoking the same `pnpm db:migrate` (or applying the same `.sql` files).

**Schema**, one migration per group (Task 1):

- `0001_extensions.sql`
- `0002_core.sql` — `raw_document`, `policy`, `law`, `law_article`, `source`, `statistic`, `policy_event`, `generated_page`
- `0003_links.sql` — `policy_law` (relation: reference|related), `policy_policy`, `policy_source`, `source_law`, `source_statistic`, `policy_statistic`; every link row carries `found_by` enum (`keyword`|`llm`|`manual`) + nullable score, so wrong links are traceable.
- `0004_chunk_search.sql` — `chunk(owner_type, owner_id, seq, text, embedding vector(1024))` + the two indexes below.

Column types to fix now: `content_hash text` (hex sha256); `region text` (`central`|`新竹市`); `plain_keywords text[]`; `cited_ids`/`raw_json` `jsonb`; `input_hash text`; all timestamps `timestamptz`; converted ROC dates as `date`.

**Indexes.**

```sql
CREATE INDEX chunk_search ON chunk
USING paradedb (id, (text::pdb.jieba)) WITH (key_field = 'id');   -- Jieba is the default; see tokenizer note below

CREATE INDEX chunk_embedding ON chunk USING hnsw (embedding vector_cosine_ops);
```

Task 1 done-when (pytest or Vitest against the compose `db`): insert one chunk of Chinese text, confirm a BM25 query on a Chinese keyword returns it. This only proves the index works — it does **not** settle the tokenizer.

**Tokenizer choice is deferred to real documents.** Jieba's default dictionary is trained on Simplified Chinese, so whether it beats `chinese_compatible` on our Traditional-Chinese legal text can only be judged on the real thing — synthetic strings prove nothing. Task 1 ships Jieba as the default so the index exists; the comparison runs **after the first crawler loaders can correctly download real documents** (全國法規, 公報, the pilots — Tasks 3–5) and real Traditional-Chinese text is in the DB. At that point, re-index a sample both ways and compare recall on real policy/law keywords before committing. Switching is a one-line index change, not a schema change.

---

## 3. Crawler foundation (`packages/crawler`)

**`http.py`** — the only code allowed to touch the network. Built on `httpx` (or `requests`).

- Browser `User-Agent` on every request (立法院/公報 reject requests without one).
- Per-host rate limit **≤ 1 request/second/host** via a per-host lock/timestamp.
- Retries with backoff on 5xx/network errors; **log every non-200** (url + status) to the run log.
- Respect `robots.txt` (fetch + cache per host).
- Never raise on 4xx — the caller logs and skips.

**`dates.py`** — `roc_to_iso("中華民國115年11月27日") → "2026-11-27"` and the `115/11/27` form (year + 1911). Pure, unit-tested (Task 2 done-when).

**`raw.py`** — `save_raw_document()` computes sha256 of the bytes, writes one `raw_document` row (url, source_name, fetched_at, content_hash, mime, raw_json for APIs / raw_text for HTML/PDF), returns the id. **Parsers read `raw_document`, never the network** — a parser fix never re-downloads. Unchanged `content_hash` ⇒ skip (leaves room for the future scheduler).

**PDF extraction** — **PyMuPDF (`fitz`)**, falling back to `pdfplumber` where layout matters (tables in 績效報告). This is the main reason the pipeline is Python.

**HTML parsing** — **BeautifulSoup + lxml**; one parser module per agency under `sources/`.

**`sources/*` contract** — each module exports `fetch(ctx)` (uses `http.py`, writes `raw_document`, returns ids) and `parse(raw_ref)` (reads `raw_document`, returns records validated against Pydantic models that mirror the Zod contracts). Bad parses fail in tests, not in the DB.

**`run.py` CLI** — `python -m crawler.run <source>` with a `--dry-run` flag (fetch nothing, write nothing). This replaces the retired TS dry-run stub as the real crawl entry point; the processing stages run from `python -m pipeline.run <stage>`.

---

## 4. Source loaders (map to plan tasks 3–7, 11)

Each loader = one `sources/*.py` module + one fixture + one pytest test. Build order follows the plan's task table. Per-source technical points:

- **全國法規 (moj_law):** download laws + orders JSON ZIPs, unzip in memory, insert `law` + `law_article` (one row per 條). Build the law-name lookup table here — it is the dictionary §5 matches against. Done-when: 全民健康保險法 and its articles query back.
- **行政院公報 (gazette):** daily ZIP = one XML index + one PDF per notice. Parse each `<Record>` per the plan's field mapping (MetaId → file name & source key; Date_Published / Comment_Deadline → `policy_event` 公布/預告; GazetteId / PCode for dedup). ROC dates via `dates.py`. Done-when: fixture `115-11-27.zip` loads 8 records with converted dates.
- **立法院 dataset 20 (ly_bills):** JSON dataset, term 11 → billNo + status + PDF link into `law`/`policy_event` as progress.
- **主計總處 (dgbas_stats):** one API-JSON call per table → `statistic` rows.
- **Pilot agency pages (nhi, hccg):** hand-written parsers; done-when a teammate confirms both pilot policies (二代健保補充費, 新竹先導公車) have linked sources.

**Dedup** (plan rule): match on `GazetteId` / law `PCode` first, then normalized title; keep one canonical record, attach every source via link tables.

---

## 5. Linking and extraction

- **`link.py` (law links):** match **full law names only** (from the `law` dictionary) against text — never single characters like 法/律. Write `policy_law`/`source_law` with `found_by='keyword'`. Embedding-similarity links get `found_by='llm'` and are sampled for a hand check. Done-when: pilots link to their laws; 20 sampled links checked by hand.
- **`stats.py` (statistics):** select number-bearing paragraphs in 績效報告, send each to Gemma via `llm.py`, get `{name, number, unit, period, quote}`. **Hard check: the `quote` must appear verbatim in the source text, else reject the row** (plan done-when; also guards against hallucination).
- **`summarize.py`:** Gemma writes `short_summary` + `full_summary` **once per changed record**, keyed by `input_hash`; never at query time.
- **Policy-row rule (important):** a `policy` row is created **only** from policy-listing sources (行政院重要政策, 施政計畫 items, the two pilots). 公報 notices, bills and reports → `source`; laws → `law`. They attach to policies via links. Enforce in the loaders, or every document becomes a "policy".

---

## 6. Embeddings and LLM

**Qwen3-Embedding-0.6B — Python sidecar (confirmed).** `packages/embed-service` loads the model once (sentence-transformers / transformers + torch, CPU is fine for 0.6B) and exposes `POST /embed → vector(1024)`. Two callers: the batch pipeline (`pipeline/embed.py`) fills `chunk.embedding` during ingestion, and the **TS API** calls the same endpoint to embed the user's query at search time. In production it is a second container in `compose.yaml`, reachable only on the internal compose network. Open weights (Apache 2.0) mean no API rate limit — the reason it runs locally rather than through Gemma.

**Gemma 4 31B (Google AI Studio free tier)** — summaries, statistic extraction, page generation only; never for retrieving raw data. `llm.py` is the single gateway with a **rate-limited queue** honoring both free-tier limits (30 requests/min **and** 10K tokens/min; a 2,000-token doc ⇒ ≤5/min). It has a "count tokens waiting" dry mode so we can apply the plan's budget rule (summarize policies only if the backlog is more than a few days of quota) before running on everything. Gemma is a language-agnostic REST API, so the TS `/generate` path can call it directly; tests **never** call it — recorded responses live in `tests/fixtures`.

**`chunk.py`:** split policy / law-article / source text into 300–500-char pieces, one `chunk` row each (`owner_type`, `owner_id`, `seq`); `embed.py` then fills `embedding`.

---

## 7. Search and retrieval

**Hybrid search.** Run BM25 (`pg_search` over `chunk.text`, Jieba) and vector similarity (pgvector cosine over `chunk.embedding`) as **two separate ranked lists**, merged by **reciprocal rank fusion**. This lets "我爸退休了還要繳" reach 《老人福利法》 with no shared words. The SQL lives with whichever side issues the query: ingestion-time similarity links from Python (`search.py`), query-time search from the TS API (`features/search`).

**Keyword-only stays a first-class mode (kept, not replaced).** BM25 keyword search is the keyword half of hybrid, and it is the only mode that runs with **no embedding sidecar, no model and no API key** — just Postgres. It is kept permanently as its own path: the `pipeline search` CLI, and a `mode=keyword|hybrid` switch on `POST /api/search` so the UI can offer keyword search and **degrade to it when the sidecar is down**. This is the robust, dependency-light demo path (shipped in the chunk-search layer, before embeddings exist).

**`POST /api/search`** → embed the query via the sidecar, run hybrid search over `policy.short_summary`, `plain_keywords` and policy chunks, return the top 3 policies (screen 06). Input = the user's description + the question chosen on screen 05.

**`POST /api/generate`** — the plan's 6 steps, in the TS API:

1. Hybrid search → candidate policy.
2. **Cache:** `generated_page` row with matching `input_hash` ⇒ return it; else show 05.5.
3. **One-hop expand** along links: `policy_law` + matching `law_article`, `policy_statistic` + `source_statistic`, `policy_source`, latest `policy_event`, ≤3 `policy_policy`. No second corpus-wide search.
4. **Trim to ~6,000 tokens** by re-ranking chunks within each group by the same hybrid score against the question. (6,000 is a guess — measure against real Gemma responses in week 3.)
5. **Generate section-by-section JSON** (TL;DR, 和我的關係, 目前階段, 決策依據, 各方論點,
   追蹤／行動). Every sentence carries the record ids it used; **the backend rejects any id not in the assembled context** (hard anti-hallucination check).
6. Save to `generated_page` with `cited_ids`; return for screen 07.

Request/response shapes are **Zod schemas in `packages/contracts`** (mirrored by Pydantic models on the Python side where the pipeline produces the same records).

---

## 8. API surface (Fastify, `apps/api`)

| Method | Route                  | Purpose                                                | Contract                 |
| ------ | ---------------------- | ------------------------------------------------------ | ------------------------ |
| GET    | `/api/health`          | exists                                                 | `healthSchema`           |
| POST   | `/api/crawler/dry-run` | exists (TS stub behind homepage button)                | `crawlerDryRunSchema`    |
| POST   | `/api/search`          | embed query (sidecar) + hybrid search → top 3 policies | new `searchSchema`       |
| GET    | `/api/policy/:id`      | policy + linked evidence                               | new `policySchema`       |
| POST   | `/api/generate`        | cache-or-generate page JSON + cited ids                | new `generatePageSchema` |

New features follow the existing `features/<name>/routes.ts` + `register*Routes(app, db)` convention. The API only reads the DB and calls two HTTP endpoints (embed sidecar, Gemma); the heavy first-round crawl/summarize/embed runs from the Python CLIs, not the request thread.

---

## 9. Testing

- **TypeScript (web/api): Vitest.** Route tests with the DB stubbed where possible; `/search` and `/generate` tested against the compose `db` (real ParadeDB) with the embed sidecar and Gemma mocked. Add `pnpm test` at the root, wired into the existing `pnpm build` CI gate.
- **Python (`crawler` + `pipeline`): pytest.** Parser tests read `tests/fixtures/` only — **never the network or Gemma** (plan rule). `pipeline/llm.py` and the embed service are mocked with recorded responses.
- **DB-backed tests** (both sides) run against ParadeDB so Jieba / pgvector behavior is exercised, not mocked — this is how Task 1 ("find a chunk by a Chinese keyword") and Task 10 ("hybrid search returns the pilot policies") are checked.
- **Retrieval test set:** the ~20 user-worded questions from the plan, each with its expected policy; assert the agreed pass mark (e.g. right policy in top 3 for 15/20) rather than by eye.

---

## 10. Build order (mirrors the plan's task table)

Same numbering as the high-level plan; each ends in a PR checked against its "done when". Week in parentheses.

1. ParadeDB in `compose.yaml`; migration runner + schema; Jieba BM25 index; `vector(1024)`. _Test: insert chunk, find by Chinese keyword._ (W1)
2. `http.py` + `dates.py`. _Tests: ROC dates, UA header._ (W1)
3. 全國法規 loader → `law`, `law_article`. (W1)
4. 公報 loader → `raw_document`, `source`, `policy_event` (field mapping). (W1)
5. Pilot sources (健保署 二代健保補充費; 新竹市 新竹先導公車). (W1)
6. 立法院 dataset 20 loader. (W2)
7. 行政院重要政策, 主計總處 API, 績效報告 PDFs. (W2)
8. Law-link extraction (`link.py`). (W2)
9. Statistics extraction with Gemma (`stats.py`), verbatim-quote check. (W2)
10. Summaries, chunking, Qwen3 vectors, hybrid search. (W2)
11. Remaining 新竹市 sources. (W3)
12. Coverage report in SQL (one command). (W3) — **also flag stale source URLs** (a liveness check over the hardcoded gov endpoints), since the crawler runs headless on another machine and a moved file fails soft; the coverage report should surface which sources last fetched non-200 so a human can refresh the URL.
13. `/api/search` + `/api/generate` with citations, wired to screens 05.5–07. (W3)

Sequencing: **Task 1 is the gate.** Nothing else starts before it merges, because it sets up both the DB and the two-language scaffold (the `crawler` and `pipeline` Python packages, the embed-service container, and retiring the TS crawler stub).

---

## 11. Open decisions (still unconfirmed)

Confirmed and no longer open: the **hybrid architecture** (TS app + Python `crawler`/`pipeline`/ embeddings, §0), the **Python embed sidecar** (§6), **ParadeDB pinned to v0.27.1-pg17** by digest (§2), and **`node-pg-migrate`** owning migrations on the TS side (§2). Still needing an answer:

1. **Jieba vs. `chinese_compatible`:** Task 1 ships Jieba as the default; the choice is settled against **real downloaded documents** once the first loaders (Tasks 3–5) land real Traditional-Chinese text in the DB, not on a synthetic string (§2).

2. **Local & page-less policy discovery (revisit, don't design yet):** the schema and one-hop retrieval already handle a policy whose facts are scattered across many sources (`source`/`policy_source`/`statistic`/`policy_event`) — assembling such a policy is not the gap. The gap is _upstream_: auto-discovering a policy that has no dedicated page and no central listing (e.g. the municipal 新竹先導公車, hand-seeded for the pilot), and crawling non-official sources (news, local-gov press releases) that the planned central-official crawlers (公報, 立法院, 主計總處, agency pages) do not target. Decision: **leave it until the pipeline is complete, then measure on real data** — how many real policies this actually misses, and whether their sources are reachable — before choosing a fix (per-city crawler, a news source, or accepting a curated seed for locals). Do not design a solution on a guess now.

The architecture is confirmed, so as part of Task 1 I will update the high-level plan's "Decisions at a glance" (the Stack row) and create the root **`CLAUDE.md`** from the plan's template (not in the repo yet), per the plan's change rule.
