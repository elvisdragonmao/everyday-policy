# Data Collection & Storage Plan for Policy Page Generation

Nov 28, 2026 · @Yang Hao Cheng

## Goal and scope

This plan collects the first round of data for analysis: we crawl the official sources once, keep the raw copies, and turn them into linked Policy, Law, Source and Statistic records plus searchable text chunks in PostgreSQL. Pages are then **pre-generated in a batch**: for every policy we assemble its evidence from the database, have Gemma write the page, validate the JSON, and store it. A later run regenerates only the policies whose inputs changed (有 diff). At query time the backend only finds the matching policy and serves the page it already built (直接給頁面) — it never generates on demand, so the 05.5 loading screen is at most a short search-and-retry wait, not a generation wait.

This matches the team's workflow design in Figma (人機互動統整與實作 · frame "workflow"); the flowchart in [`docs/workflow.md`](docs/workflow.md) reproduces it, and the sections below are the written build spec for it. The three offline stages — **爬取資訊 → 關聯資訊 → 生頁面** — run as a batch pipeline; the **使用者查詢** path is the only thing that runs online.

- **What a generated page needs:** the policy itself, the laws it rests on, where it is in the process, numbers from official statistics, and who said what about it. This follows the page flow in 專案資料來源整理: 生活經驗 → 相關政策 → 和我的關係 → 目前階段 → 決策依據與各方論點 → 追蹤／行動.
- **Scope:** every central government or 新竹市政府 policy that is in our database. A policy we have not crawled gets no page. To catch parser and linking bugs early, run 2 pilot policies end to end and check them by hand first, then run the same pipeline on every source and spot-check a random sample of the rest. Pilot policies: 新竹先導公車 (新竹市) and 二代健保補充費 (central), so the pilot covers both a local and a central source chain.
- **Out of scope for the next three weeks:** other cities and counties, the Opinion Cluster work (各方論點), a recurring crawl scheduler (stored raw copies and content hashes leave room for one), and live crawling at query time. The page generator only reads what is already in the database.

## Decisions at a glance

Every row below is agreed and is what Claude Code builds against. To change one, comment on its row; once the team agrees, update the row here and the matching line in `CLAUDE.md` in the same PR.

| Area | Decision |
| --- | --- |
| Goal | First round of data for analysis, crawled once; no recurring scheduler yet |
| Coverage | Every central government and 新竹市政府 policy in our database |
| Pilot policies | 新竹先導公車, 二代健保補充費; checked by hand end to end, the rest by random sample |
| Out of scope | Other cities and counties, Opinion Cluster (各方論點), the scheduler, live crawling at query time |
| Stack | React, FastAPI, PostgreSQL with ParadeDB pg\_search and pgvector |
| Crawling | Python Requests + BeautifulSoup, browser User-Agent, raw copy and content hash stored before parsing |
| Keyword search | BM25 via pg\_search with the Jieba tokenizer |
| Vector search | Qwen3-Embedding-0.6B run locally, `vector(1024)`, merged with BM25 by rank |
| LLM | Gemma 4 31B on the Google AI Studio free tier (30 requests, 10K tokens per minute), for summaries, chart generation, relation queries and page generation |
| Relation building | For each policy's own document, hybrid-query the corpus for Top-N related policies and Top-N related documents (laws, news, …); store every link as a relation row (公共政策對於所有東西的 relation) |
| Page generation | Batch, offline: `for i in 公共政策`, and `if 有 diff`, assemble the DB records into one JSON → feed Gemma w/ prompt → validate returned JSON format → store back to the database. No on-demand generation |
| Query serving | 使用者提問 → Gemma 產 query → embedding + BM25 查 Policy → if the best policy's similarity passes the threshold or candidates are few, 直接給頁面 (serve the pre-built page); otherwise reformulate the query and retry, bounded by `i < 3` |
| Social sources | 爬社群 Threads: 洗出留言, then store 板 / 內文 / comment / 網址 / 網站, one record per comment (一條一條存) |
| Charts & keywords | Gemma draws charts and writes summaries per policy (存資料庫); bold text is extracted into a keyword table (抓粗體) |
| Data model | The ERD tables plus `law_article`, `policy_event`, `chunk`, `keyword`, `generated_page` (Storage schema below) |

## Data sources

Start with the sources that already work as bulk files or APIs, then add HTML and PDF pages for every policy those sources list. Every request sends a browser User-Agent; the 立法院 and 公報 endpoints refuse requests without one.

| Source | What we take | Fills | How we get it | Week |
| --- | --- | --- | --- | --- |
| [全國法規資料庫](https://law.moj.gov.tw/api/swagger/index.html) | Full text of central laws and orders, amendment history | Law | [Laws JSON ZIP](https://law.moj.gov.tw/api/ch/law/json), [orders JSON ZIP](https://law.moj.gov.tw/api/ch/order/json) | 1 |
| [行政院重要政策](https://www.ey.gov.tw/Page/2124AB8A95F79A75) | Policy list, category, background, measures | Policy | HTML scrape | 1 |
| 主管機關 policy pages (e.g. [健保署](https://www.nhi.gov.tw/ch/cp-2841-baaa2-3150-1.html)) | Description, linked laws, results reports | Policy, Source | HTML scrape, one parser per agency | 1 |
| [立法院開放資料 議案 (20)](https://data.ly.gov.tw/getds.action?id=20) | Bill number, status, PDF/DOC links | Law (progress) | JSON/XML/CSV dataset | 2 |
| [行政院進行中法案](https://www.ey.gov.tw/Page/C2041ED9723C27D9) | Executive Yuan draft bills | Law (progress) | PDF | 2 |
| [主計總處總體統計 API](https://nstatdb.dgbas.gov.tw/dgbasall/download/API%E8%AA%AA%E6%98%8E%E6%96%87%E4%BB%B6.pdf) | Price, wage, household time series | Statistic | API-JSON, one table per call | 2 |
| [政府資料開放平臺](https://data.gov.tw/) | Datasets tied to each policy | Statistic | CSV/XML/JSON per dataset | 2 |
| 各部會績效報告, 施政計畫, 施政方針與報告 | Paragraphs with numbers, related-law mentions | Source, Statistic | PDF download + text extraction | 2 |
| 新竹市 法規, 公報, 施政計畫, [公開資料 API](https://opendata.hccg.gov.tw/api/v3/page), 績效報告 | Local rules and results | Law, Source, Statistic | HTML, PDF, API | 3 |
| [行政院公報](https://gazette.nat.gov.tw/egFront/), [JOIN](https://join.gov.tw/) | Draft notices, comment deadlines, petitions | Law (progress), Source | Daily ZIP from [open data](https://gazette.nat.gov.tw/egFront/openData01.do): one XML index plus one PDF per notice, back to 民國94年. JOIN: HTML | Later |
| News and fact-checks ([公視](https://news.pts.org.tw/hotTopic), [報導者](https://www.twreporter.org/topics), [台灣事實查核中心](https://tfc-taiwan.org.tw/qa/)) | Claims and viewpoints for 各方論點 | Source (is\_official = false) | HTML scrape | Later |
| 社群 Threads | Public reactions and comments on a policy | Source (is\_official = false); one row per comment with 板 / 內文 / comment / 網址 / 網站 | HTML scrape, 洗出留言, 一條一條存 | Later |

The crawler note says “Requests 打 API” for every source, but only the law ZIPs, the 立法院 dataset, the 主計總處 API, data.gov.tw and the 新竹市 open data are APIs or files. The rest need BeautifulSoup for HTML and a PDF text extractor.

### Confirmed sources by crawl category

[`crawl-data-plan.md`](crawl-data-plan.md) live-probed every source on 2026-12-04 and records each one's real data type, structure, extraction tool and Markdown/keyword handling. The table below is that source list, each tagged with the **爬取資訊** category it belongs to in the workflow ([`docs/workflow.md`](docs/workflow.md)). See `crawl-data-plan.md` (ids A1–D5 match this table) for the per-source extraction detail.

The five 爬取資訊 categories:

- **爬法案** — laws, orders and bills → `law`, `law_article`, law progress
- **爬公共政策** — policy listings and cabinet policy decisions → `policy` (and `source` / `policy_event`)
- **爬施政報告** — governance plans, guidelines and performance reports → `source`, `statistic`, `policy_event`
- **爬資料** — open-data / statistics endpoints → `statistic`
- **爬社群 Threads** — public reactions and comments → `source` (is\_official = false)

| 爬取資訊 category  | #   | Source                              | Fills                    | In this stack?            |
| ------------------ | --- | ----------------------------------- | ------------------------ | ------------------------- |
| **爬法案**         | A1  | 全國法規資料庫                      | `law`, `law_article`     | Deferred (laws)           |
| **爬法案**         | B1  | 行政院進行中法案                    | `law`, `source`          | Deferred (laws)           |
| **爬法案**         | D1  | 新竹市主管法規                      | `law`, `law_article`     | Deferred (laws)           |
| **爬法案**         | D2  | 新竹市公報                          | `source`, `policy_event` | Deferred (laws)           |
| **爬公共政策**     | A2  | 行政院重要政策 (dataset 34)         | `policy`                 | Yes                       |
| **爬公共政策**     | A3  | 行政院院會決議／議案 (dataset 40)   | `source`, `policy_event` | Yes                       |
| **爬公共政策**     | B2  | 行政院重要政策 (HTML)               | `policy`                 | Duplicate of A2 — skipped |
| **爬公共政策**     | B4  | 國家施政計劃 (NDC) ⚠ Cloudflare     | `policy`                 | Yes (blocked — see below) |
| **爬公共政策**     | D3  | 新竹市施政計畫                      | `policy`, `source`       | Yes                       |
| **爬施政報告**     | A4  | 行政院施政方針與報告 (dataset 98)   | `source`, `policy_event` | Yes                       |
| **爬施政報告**     | B3  | 行政院施政方針與報告 (HTML)         | `source`, `policy_event` | Duplicate of A4 — skipped |
| **爬施政報告**     | C1  | 財政部績效報告                      | `source`, `statistic`    | Yes                       |
| **爬施政報告**     | C2  | 主計總處績效報告                    | `source`, `statistic`    | Yes                       |
| **爬施政報告**     | C3  | 人事行政總處績效報告                | `source`, `statistic`    | Yes                       |
| **爬施政報告**     | D5  | 新竹市施政績效報告                  | `source`, `statistic`    | Yes                       |
| **爬資料**         | D4  | 新竹市公開資料 API                  | `statistic`              | Yes                       |
| **爬資料**         | E1  | 中央統計 (主計總處 via data.gov.tw) | `source`, `statistic`    | Yes (`central-stats`)     |
| **爬社群 Threads** | —   | _(none probed yet)_                 | `source`                 | Deferred (Threads)        |

**Category judgement calls.** A3 (院會決議／議案) is cabinet policy decision-making, so it sits under 爬公共政策 even though it fills `source`/`policy_event` rather than `policy`. B4 (國家施政計畫) and D3 (新竹市施政計畫) are governance _plans_ that create `policy` rows per the "Where policy rows come from" rule, so they are 爬公共政策, not 爬施政報告 (which is governance _reports_).

**Stack scope.** No 爬社群 Threads source has been probed yet. Per the stack plan, **爬法案 and 爬社群 Threads are out of scope for the current infra → crawler → linking stack**, so A1, B1, D1, D2 and any Threads source are deferred. The crawler PR implements **爬公共政策, 爬施政報告 and 爬資料** (A2, A3, A4, B4, C1, C2, C3, D3, D4, D5). **B2 and B3 are the HTML views of the A2 / A4 open-data APIs — the same content — so they are skipped in favour of the APIs** (crawl-data-plan: prefer the API). The `law` / `law_article` tables are still created by the infra migration; they just stay empty this stack.

**Central statistics (E1, implemented as `central-stats`).** The central macro indicators — **CPI (6019), 失業率 (6637), 薪資 (9634), GDP/國民所得 (44218), 家庭收支 (6565)** — are reached through a curated **data.gov.tw dataset-id allowlist → keyless metadata → the provider's current file** on `ws.dgbas.gov.tw` (verified fresh — CPI latest 2026M10). The 主計總處 **nstatdb SDMX-JSON API is frozen** at 2020–2021 (not used), and a generic data.gov.tw crawler is skipped (search is key-gated and the datasets are heterogeneous). The provider files come in three shapes — `<Obs>` SDMX XML (CPI, GDP), flat `<DataCollection>` XML (失業率, 薪資) and CSV (家庭收支) — all auto-detected. Volume is bounded to recent years (`SINCE`, default 2020). See crawl-data-plan **Group E** for the per-source detail.

行政院公報 daily XML: each `<Record>` is one notice and maps onto our tables like this. Dates come as 中華民國115年11月27日 and need converting (115 + 1911 = 2026).

| XML field                                         | Example                                  | Goes to                                                           |
| ------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| MetaId                                            | 169782 (same name as the PDF)            | `source` key, PDF file name                                       |
| Title, ThemeSubject, Explain                      | 財政部令：修正「…共通規範」…             | `source.summary`, chunk text; 「」 names feed law-link extraction |
| HTMLContent, GazetteHTML                          | full notice as HTML, page link           | `raw_document`, `source.link`                                     |
| Doc\_Style\_LName, Doc\_Style\_SName              | 行政規則; 行政程序法第159條…             | document type and legal basis                                     |
| PubGov, UndertakeGov                              | 財政部; 財政部國庫署                     | `source.publisher`, agency                                        |
| Date\_Published, Comment\_Deadline, Comment\_Days | 115/11/27; empty here                    | `policy_event` (公布, or 預告 with deadline)                      |
| GazetteId                                         | 台財庫字第11503765340號                  | stored for citing                                                 |
| Keyword, Category, Cake                           | 菸酒管理法; 510(財政稅務); 4C5(菸酒管理) | `plain_keywords`, filters                                         |

## Collection pipeline

The first round runs every source once through the same steps. We store a content hash per page so a later scheduled re-crawl can skip unchanged pages; this plan does not build that scheduler.

See the full pipeline as a flowchart in [`docs/workflow.md`](docs/workflow.md) (爬取資訊 → 關聯資訊 → 生頁面, plus the online 使用者查詢 path).

- **Extract links, laws:** match law names against the `law` table built from the 全國法規 ZIP (《老人福利法》, 全民健康保險法). Single characters such as 法 and 律 appear in almost every sentence, so matching uses full law names only.
- **Extract links, statistics:** take paragraphs in 績效報告 that contain numbers, then have Gemma return name, number, unit, period and the quoted sentence for each.
- **Summarize and chart:** Gemma writes `short_summary` and `full_summary` once per changed record, never at query time (生總結). For policies it also drafts charts from the linked statistics (丟給 AI 畫圖表), stored with the generated page. The free tier allows 30 requests and 10K tokens per minute, so the queue must space calls out; a 2,000-token document means at most 5 per minute.
- **Keywords:** pull the bold runs out of each cleaned document (抓粗體) and store them in the `keyword` table, in addition to the free-text `plain_keywords`. These feed keyword search and the link step.
- **Threads / social:** 爬社群 Threads, 洗出留言 (drop non-comment chrome), then store each comment as its own `source` row with 板 / 內文 / comment / 網址 / 網站 — one record at a time (一條一條存), so individual comments stay citable.
- **Chunk by paragraph:** split each cleaned body into paragraphs (內文切成 paragraph) before embedding and BM25, and keep each chunk's pointer back to its source paragraph (從 paragraph 對回文件 paragraph) so a retrieved chunk can be traced to the exact place it came from.

**Budget Gemma before running it on everything.** The free tier allows 10K tokens a minute, at most about 14 million a day with the queue running nonstop. After the week 1 loaders, count the tokens in all text waiting for a summary or statistic extraction. If that is more than a few days of quota, summarize policies only, and extract statistics only from 績效報告 already linked to a policy.

**Crawl politely.** At most 1 request per second per site, follow robots.txt, and log every non-200 response. Because raw copies are kept, a parser fix never needs a second download.

**Deduplicate across sources.** The same rule can appear in 公報, on the agency site and in 全國法規. Match on GazetteId or the law's PCode first, then on normalized title, and keep one record with every source linked to it.

## Storage schema

Keep the [ERD](https://app.diagrams.net/#G1jrxHUSZgYRYEA4Djr-1LGEEvEAiBJ0lO) entities as tables, store every relationship as a link table with a type, and add one `chunk` table that holds all searchable text. Rows marked _proposed_ are not in the ERD yet; the team should agree on them before week 1 ends.

| Table | Key columns | Why it exists | In ERD |
| --- | --- | --- | --- |
| `raw_document` | url, source\_name, fetched\_at, content\_hash, mime, raw\_json / raw\_text | Exact copy of what we fetched, so we can re-parse without re-crawling and skip unchanged pages | Yes (Webpage, Source raw content) |
| `policy` | name, agency, region, measure\_type, plain\_keywords, short\_summary, full\_summary, url | One row per policy page; short\_summary is what search matches, full\_summary feeds the TL;DR | Yes |
| `law` | moj\_pcode, name, level, progress, summary, last\_amended | Central and local laws and orders | Yes |
| `law_article` | law\_id, article\_no, text, amended\_on | Lets a page quote the exact article instead of the whole law | Proposed |
| `source` | raw\_document\_id, is\_official, link, publisher, published\_at, summary | Any document we cite: reports, plans, news | Yes |
| `statistic` | name, number, unit, period, region, source\_id, quote | One number with its unit, period and the sentence it came from | Yes (Statistic Numbers) |
| `policy_event` | policy\_id or law\_id, stage, date, source\_id | 提案, 預告, 三讀, 公布, 施行 as separate dated events, so 目前階段 is not a single progress field | Proposed |
| `chunk` | owner\_type, owner\_id, seq, source\_paragraph, text, embedding | One paragraph of every policy, law article and source (內文切成 paragraph); `source_paragraph` points back to the exact paragraph it came from; the only table search runs on | Proposed |
| `keyword` | owner\_type, owner\_id, term, weight | Bold runs pulled from each document (抓粗體); feeds keyword search and link matching | Proposed |
| `generated_page` | policy\_id, content\_json, chart\_json, cited\_ids, model, input\_hash, generated\_at | The page Gemma wrote in the batch run and the records it used; `chart_json` holds the AI-drawn charts; `input_hash` is what the next batch compares to decide 有 diff | Proposed |
| `opinion` | speaker, said\_at, claim, frame, source\_id | Claims for 各方論點, grouped with the Opinion Cluster methods | Proposed, later |

**Where policy rows come from.** A `policy` row is created only from sources that list policies: 行政院重要政策, items in 國家施政計畫 and 新竹市施政計畫, plus the two pilots. Everything else (公報 notices, bills, reports) becomes a `source` row, and laws become `law` rows. These attach to policies through law links and embedding similarity; similarity links are marked `similarity` (distinct from Gemma-authored `llm` links) and sampled for a hand check. Without this rule, every crawled document can turn into its own “policy”.

Link tables, one per ERD relationship: `policy_law` (relation = reference or related), `policy_policy`, `policy_source`, `source_law`, `source_statistic`, `policy_statistic`. Each row also stores how the link was found (keyword match, similarity, LLM, manual) so wrong links can be traced and removed.

pg\_search needs a Chinese tokenizer; the default splits on spaces and would treat a whole Chinese sentence as one word. ParadeDB ships [Jieba](https://docs.paradedb.com/documentation/tokenizers/available-tokenizers/jieba), set per column:

```sql
CREATE INDEX chunk_search ON chunk
USING paradedb (id, (text::pdb.jieba))
WITH (key_field = 'id');
```

Jieba's default dictionary is trained on Simplified Chinese, so test it on our Traditional Chinese text in week 1. The fallback is `chinese_compatible`, which indexes each character separately.

Each chunk also gets a 1024-dimension vector from [Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B), stored in a pgvector column (`vector(1024)`) on the same row; pg\_search already requires pgvector. The model has [open weights under Apache 2.0](https://qwenlm.github.io/blog/qwen3-embedding), so we run it ourselves on a laptop with no API rate limit; Gemma is used only for summaries and page generation. Search runs BM25 and vector similarity separately and merges the two ranked lists (for example with reciprocal rank fusion). That way a vague description such as “我爸退休了還要繳” can still find 《老人福利法》 even when they share no words.

## Relation building (關聯資訊)

Once documents are cleaned, chunked and embedded, build the links between policies and everything else **ahead of time**, so page generation and query serving both read a ready-made graph instead of searching the whole corpus.

1. **Query from the policy's own document.** For each policy, take its document (拿公共政策的文件去 Query) and run the same hybrid search (BM25 plus vector similarity over paragraph chunks) against the rest of the corpus.
2. **Keep the top matches.** Retrieve the Top-N related policies (取出 Top N 相關政策) and the Top-N related documents — laws, news, reports (取出 Top N 相關文件（法律、新聞、等）).
3. **Store every relation.** Write each match to its link table (`policy_policy`, `policy_law`, `policy_source`, …) — the database's record of 公共政策對於所有東西的 relation. Every row stores how it was found (keyword, similarity, llm, manual) and similarity links are sampled for a hand check.

Law-name matches against the `law` table and the bold-text keyword matches run here too, alongside the embedding similarity, so a link can come from an exact name, a shared keyword, or vector proximity.

## Page generation (生頁面, batch)

Pages are built offline, not when a user asks. Run one pass over every policy:

```text
for i in 公共政策:
    if 有 diff (input_hash changed since last run):
        整理 → JSON        # assemble the policy, its linked laws, articles, statistics,
                           #   sources, events, charts and related policies into one JSON
        餵給 AI w/ prompt   # Gemma writes the page, section by section
        驗證回傳 JSON 格式   # validate the returned JSON shape and that every cited id
                           #   was in the context; reject and retry on failure
        存回資料庫          # save content_json + chart_json + cited_ids to generated_page
```

- **`有 diff` is the only trigger.** The batch recomputes `input_hash` from the policy and every record linked to it; a policy whose inputs are unchanged is skipped, so the free-tier Gemma quota is spent only on what actually changed.
- **Sections.** The JSON has one field per section (TL;DR, 和我的關係, 目前階段, 決策依據, 各方論點, 追蹤／行動). Every sentence carries the ids of the records it used, and the backend rejects ids that were not in the assembled context.
- **Token budget.** Trim each group of linked chunks by hybrid score until the assembled context is about 6,000 tokens, leaving room for the answer under the 10K tokens/min limit. This 6,000-token budget is a starting guess; check it against real Gemma responses in week 3.

## Query-time serving (使用者查詢, online)

The only online path. It finds the right policy and serves the page the batch already built — it never generates:

1. **使用者提問.** The user describes their situation (and the question picked on screen 05).
2. **Model 產 Query.** Gemma turns that into a search query.
3. **Embedding, BM25 查 Policy.** Hybrid search over `policy.short_summary`, the `keyword` table and policy chunks.
4. **Check the result.** Does the best policy's similarity pass the threshold, and are the candidates few (查出的 Policy 最好的 similarity 有沒有過 threshold、candidate 不多)?
   - **true ‖ i < 3 → 直接給頁面.** Good enough, or already retried enough: open the pre-built `generated_page` (screen 06 → 07) with no generation wait.
   - **false; i++ → back to Model 產 Query.** Reformulate and search again, bounded at 3 tries so a vague question still converges.

If a matched policy has no `generated_page` row yet (not in this round's coverage), it gets no page — the same scope rule as the rest of the plan.

## Three-week schedule

Week 1 gets the pilot policies and all central laws into the database, week 2 crawls every central and 新竹市 source and makes search return the right policies, and week 3 generates pages from them for the demo.

&#91;embedded content: three-week schedule · 3 workstreams, 3 weekly checkpoints\]

Each checkpoint is a test: the pilot records exist and are correct, the right 3 policies come back for the interview situations, and the prototype flow from 05 to 07 runs on real data.

**What the first round produces for analysis:** a coverage report straight from SQL. It shows policies per agency and per source, the share of policies with at least one linked law, the share with at least one statistic, and parse failures or blocked requests per source. The team reads it before deciding what to crawl next.

**A test set for the week 2 checkpoint:** write about 20 questions in users' own words, taken from the interview situations, each with the policy it should find. Agree on the pass mark (for example, the right policy in the top 3 for 15 of 20) before running it, so “right top 3 found” is measured rather than judged by eye.

## Building it with Claude Code

One repo, one `CLAUDE.md` that carries the decisions above, and one Claude Code session per task below. Each task ends in a pull request that a teammate checks against its “Done when” column.

**Repo layout**

```text
crawler/http.py      shared client: browser User-Agent, per-host rate limit, retries, logs non-200
crawler/dates.py     ROC date conversion (中華民國115年11月27日 → 2026-11-27)
crawler/sources/     one module per source: fetch() saves raw_document, parse() returns records
db/migrations/       schema as SQL files, applied in order
pipeline/            link.py, relate.py, stats.py, summarize.py, charts.py, keywords.py, chunk.py, embed.py, generate.py, llm.py
api/                 FastAPI: /search (query loop), /policy/{id}; generate.py is a batch job, not a request handler
web/                 React screens 05 to 07
tests/fixtures/      saved pages and ZIPs per source, so tests never hit a live site
docker-compose.yml   ParadeDB image (pg_search + pgvector)
```

**`CLAUDE.md`** at the repo root. Claude Code reads it at the start of every session, so it repeats the rules that keep sessions consistent:

```markdown
# 日常政策所 data pipeline

Goal: first-round crawl of central and 新竹市 policy data into PostgreSQL. No scheduler. Decisions and schema: https://claude.ai/artifact/4YAt422Y6byBSnDLRfiqot

## Rules

- Every request goes through crawler/http.py.
- Save raw_document (url, content_hash, raw) before parsing; parsers read raw_document, never the network.
- Dates: use crawler/dates.py for ROC dates.
- Text stays Traditional Chinese.
- Tests use tests/fixtures only; never call Gemma or a live site in tests.
- Gemma calls go through pipeline/llm.py (queue: 30 requests/min, 10K tokens/min).
- Every link row records how it was found: keyword, similarity, llm or manual.
- Relations are precomputed into the link tables (pipeline/relate.py); retrieval reads them, it never re-searches the whole corpus.
- Pages are built in the batch job (pipeline/generate.py), only when input_hash changed (有 diff); query time serves generated_page and never generates on demand.

## Commands

docker compose up -d db python -m db.migrate python -m crawler.run <source> pytest
```

**Tasks, in order**

| # | Task to give Claude Code | Done when | Week |
| --- | --- | --- | --- |
| 1 | Repo, docker-compose with ParadeDB, migrations for every table in Storage schema, Jieba BM25 index, `vector(1024)` column | A test inserts a chunk and finds it by a Chinese keyword | 1 |
| 2 | `crawler/http.py` and `crawler/dates.py` | Tests pass for ROC dates and the User-Agent header | 1 |
| 3 | 全國法規 loader: laws and orders JSON ZIPs into `law`, `law_article` | 全民健康保險法 and its articles query back | 1 |
| 4 | 公報 loader: daily ZIP into `raw_document`, `source`, `policy_event`, per the field mapping under Data sources | Fixture 115-11-27.zip loads 8 records with converted dates | 1 |
| 5 | Pilot sources: 健保署 pages for 二代健保補充費, 新竹市 pages for 新竹先導公車 | Both policies have linked sources, checked by a teammate | 1 |
| 6 | 立法院 dataset 20 loader (term 11 JSON) | Bills load with billNo, status and PDF link | 2 |
| 7 | 行政院重要政策, 主計總處 API, 績效報告 PDFs | Each source has a fixture test and a row count in the run log | 2 |
| 8 | Law-link extraction: law names in text matched to `law` | Pilots link to their laws; 20 sampled links checked by hand | 2 |
| 9 | Statistics extraction with Gemma: name, number, unit, period, quote | Every quote is found word for word in its source text | 2 |
| 10 | Summaries + charts, keyword extraction (bold → `keyword`), paragraph chunking with source-paragraph back-pointers, Qwen3-Embedding-0.6B vectors, hybrid search | Hybrid search returns the pilot policies for test questions; each chunk traces back to its source paragraph | 2 |
| 11 | Relation building (batch): policy-doc query → Top-N related policies and Top-N related documents → link tables, with match type recorded | Pilot policies link to their laws, sources and related policies; 20 sampled links checked by hand | 2 |
| 12 | 爬社群 Threads loader: each comment stored as its own `source` row (板 / 內文 / comment / 網址 / 網站, 一條一條存) | Fixture thread loads each comment as its own citable row | 3 |
| 13 | Remaining 新竹市 sources | Fixture tests pass; counts logged | 3 |
| 14 | Coverage report in SQL | One command prints the report | 3 |
| 15 | Batch page generation (`for i in 公共政策`, `if 有 diff`): assemble JSON → Gemma → validate JSON → `generated_page` (with `chart_json`) | Pilot pages build from the DB; every cited id was in the context; a re-run skips unchanged policies | 3 |
| 16 | `/search` with the query-reformulation loop (threshold + candidate check, retry to `i < 3`) serving pre-built pages to screens 05.5 → 07 | Demo runs on real data; a good match serves the stored page with no generation wait | 3 |

**How each task runs**

1. Open Claude Code in the repo, switch to plan mode, and paste the task row plus the doc section it depends on.
2. Read the plan it proposes and correct it before any code is written.
3. Let it implement with fixture tests, then run `pytest` yourself.
4. Open a pull request; a teammate reviews it against “Done when” and merges.
5. If the task needs a choice the decisions table does not cover, stop and raise it as a comment on this doc first.

## Open questions

- [ ] Update the prototype to 新竹市 to match the scope: screens 05 and 06 still show 已取得位置：臺北市 and a 臺北市 subsidy link.
