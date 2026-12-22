# Database schema plan

The database holds the first-round crawl as linked **Policy / Law / Source / Statistic** records plus the searchable text and the pages the batch generates. This doc is the schema design.

**Sources, in priority order:**

1. **Our plan** — [`../Data Collection & Storage Plan for Policy Page Generation.md`](../Data%20Collection%20%26%20Storage%20Plan%20for%20Policy%20Page%20Generation.md) and the workflow it encodes, [`workflow.md`](workflow.md). **This wins on every conflict.**
2. **The PoC schema** on branch `pipeline/deploy-embed` (`db/migrations/0001`–`0005`), reused where it already matches the plan.

Where the two differ, this doc follows the plan and flags the change under [Deltas from the PoC](#deltas-from-the-poc).

## Stack and conventions

- **Postgres 17** with **ParadeDB `pg_search`** (BM25) and **`pgvector`** (vector similarity). `pg_search` requires `pgvector`; both are created explicitly in `0001_extensions.sql`.
  - ⚠️ `compose.yaml` on `main` still runs the stock `postgres:17-bookworm` image, which has neither extension. Building the schema means switching the `db` service to a ParadeDB image (ParadeDB ships `pg_search` + `pgvector`) or a Postgres image with both installed. Tracked as an open question below.
- **Database / role:** `everyday_policy` / `everyday_policy` (see `compose.yaml`, `apps/api/src/db/pool.ts`).
- **Keys:** every table has `id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY`.
- **Migrations:** plain SQL in `db/migrations/NNNN_name.sql`, each with an `-- Up Migration` / `-- Down Migration` split, applied in numeric order by `node-pg-migrate` (`pnpm db:migrate` / `db:migrate:down`). The TS side owns migration so they run in the container Dokploy deploys.
- **Text stays Traditional Chinese.** Dates are stored as `date` / `timestamptz` after ROC conversion.
- **Timestamps** default to `now()` and are `timestamptz`.

## Saved topics

Migration `0037` merges the former read-later list into `app_follow`, keeping the earliest save time for each account and topic. The primary key is `(account_id, policy_key)`. A pending topic uses `chat-<conversation UUID>-<turn index>`. Completing the page replaces that key with `page-<id>` in the same transaction. Existing policy pages use a numeric policy ID. The two save buttons and both API routes update this same membership. Rolling back moves pending turns to `app_read_later` and keeps completed pages in `app_follow`.

## Conversation images

Migration `0038` adds `app_conversation_image`, which holds the pictures people attach to analysis messages (PNG, JPEG or WebP bytes). A turn in `app_conversation.turns` keeps only `imageId`. Images belong to the account, not the conversation, because a fork copies earlier turns. Deleting the account deletes them. `GET /api/account/conversation-images/:id` serves an image only to its account. When a later message has no picture, the server reads back the latest one since the last completed answer.

## AI task settings

`ai_setting` stores one row per task (`analysis` or `generation`). The provider is `claude` or `codex` for a CLI login, or `anthropic` or `openai` for a server-side API key (migration `0035`). The optional `model` and `effort` columns select the model and reasoning effort. The admin panel stores keys outside the database in the app account’s private directory, backed by the `ai_api_keys` volume in Compose. To roll back `0035`, first switch any API tasks to a CLI in the admin panel.

## ERD

```mermaid
erDiagram
    raw_document ||--o{ source : raw_document_id
    source       ||--o{ statistic : source_id
    law          ||--o{ law_article : law_id

    policy ||--o{ generated_page : policy_id
    policy ||--o{ policy_event : policy_id
    law    ||--o{ policy_event : law_id
    source ||--o{ policy_event : source_id

    policy    ||--o{ policy_law : ""
    law       ||--o{ policy_law : ""
    policy    ||--o{ policy_policy : "(self, related)"
    policy    ||--o{ policy_source : ""
    source    ||--o{ policy_source : ""
    source    ||--o{ source_law : ""
    law       ||--o{ source_law : ""
    source    ||--o{ source_statistic : ""
    statistic ||--o{ source_statistic : ""
    policy    ||--o{ policy_statistic : ""
    statistic ||--o{ policy_statistic : ""
```

`chunk` and `keyword` are **polymorphic** (`owner_type` + `owner_id` over `policy | law_article | source`) and carry no foreign key, so they are left out of the ERD and described below.

## Core tables (`0002_core.sql`)

### `raw_document` — exact copy of every fetched page

Lets parsers re-run without re-crawling, and `content_hash` lets a later scheduler skip unchanged pages.

| Column                  | Type          | Notes                                 |
| ----------------------- | ------------- | ------------------------------------- |
| `url`                   | text NOT NULL |                                       |
| `source_name`           | text NOT NULL | which loader fetched it               |
| `fetched_at`            | timestamptz   | default `now()`                       |
| `content_hash`          | text NOT NULL | indexed; `UNIQUE (url, content_hash)` |
| `mime`                  | text          |                                       |
| `raw_json` / `raw_text` | jsonb / text  | whichever the fetch produced          |

### `policy` — one row per policy page

`short_summary` is what search matches; `full_summary` feeds the TL;DR. Rows are created **only** from sources that list policies (行政院重要政策, 施政計畫 items, the two pilots), per the plan's "Where policy rows come from" rule.

| Column                          | Type          | Notes                                                                                                                          |
| ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `name`                          | text NOT NULL |                                                                                                                                |
| `agency`, `measure_type`, `url` | text          |                                                                                                                                |
| `region`                        | text NOT NULL |                                                                                                                                |
| `plain_keywords`                | text[]        | free-text keywords; default `{}`                                                                                               |
| `short_summary`, `full_summary` | text          | written once per changed policy (see below)                                                                                    |
| `summary_input_hash`            | text          | **`0005`** — hash of the evidence the summary was written from; the summarize stage skips a policy whose evidence is unchanged |
| `summary_model`                 | text          | **`0005`** — which model wrote the summary                                                                                     |

### `law` / `law_article`

`law` holds central and local laws and orders (`moj_pcode` is unique). `law_article` lets a page quote the exact article (`UNIQUE (law_id, article_no)`, `ON DELETE CASCADE`).

- `law.abandoned` (**`0012`**, boolean, default `false`): the law or order is repealed (全國法規資料庫 `LawAbandonNote`). Repealed ones are kept so older documents that cite them still link. `law.progress` stays reserved for legislative progress.
- `law_article.article_no` holds the article code `pipeline link` records in `source_law.articles` / `policy_law.articles`: `184` for 第 184 條, `10-2` for 第 10 條之 2. A cited code therefore joins straight to its row; pages render it back as 第 N 條.
- Each law's source JSON and its Markdown (`# 名稱`, 前言, headings, `**第 1 條**` + text) are kept as one `raw_document` per law (`source_name` 全國法規資料庫), with no `source` row, so `pipeline chunk` chunks `law_article` only.

### `source` — anything we cite

Reports, plans, news, and **Threads comments** (one row per comment, `is_official = false`).

| Column                         | Type                    | Notes                                                                                                                             |
| ------------------------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `raw_document_id`              | bigint → `raw_document` | `ON DELETE SET NULL`                                                                                                              |
| `is_official`                  | boolean NOT NULL        | default `true`; `false` for news / Threads                                                                                        |
| `link`, `publisher`, `summary` | text                    | 網址 / 網站 / 內文                                                                                                                |
| `published_at`                 | date                    |                                                                                                                                   |
| `external_id`                  | text                    | indexed; native id (公報 GazetteId, bill number) for citing and cross-source dedup                                                |
| `meta`                         | jsonb                   | **proposed (plan)** — type-specific fields that have no column of their own, e.g. a Threads comment's 板 and author; default `{}` |

### `statistic` — one number with its context

`name`, `number numeric`, `unit`, `period`, `region`, `source_id` (→ `source`, `SET NULL`), `quote` (the sentence it came from — every quote must be found word-for-word in its source text).

### `policy_event` — dated process steps

提案 / 預告 / 三讀 / 公布 / 施行 as separate dated events, so 目前階段 is not a single progress field. Anchored to a `policy`, a `law`, or a `source` — a `CHECK` requires at least one anchor, since a 公報 notice becomes an event before law-linking fills in `law_id`/`policy_id`. The crawler's 院會決議 / 施政報告 events start source-only; `pipeline link-events` fills in `policy_id`/`law_id` from the event's title, one row per policy it is about (see `link-data-plan.md`).

### `generated_page` — the page the batch built

Cache of the page Gemma wrote and the records it cited, keyed by `UNIQUE (policy_id, input_hash)`.

| Column         | Type              | Notes                                                                                                                                                  |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `policy_id`    | bigint → `policy` | `ON DELETE CASCADE`                                                                                                                                    |
| `content_json` | jsonb NOT NULL    | one field per section (TL;DR, 和我的關係, 目前階段, 決策依據, 各方論點, 追蹤／行動)                                                                    |
| `chart_json`   | jsonb             | **proposed (plan)** — the AI-drawn charts (丟給 AI 畫圖表); default `'[]'`                                                                             |
| `cited_ids`    | jsonb NOT NULL    | the records each sentence used; default `'[]'`                                                                                                         |
| `model`        | text              |                                                                                                                                                        |
| `input_hash`   | text NOT NULL     | the batch computes this from canonical policy and evidence JSON, including `promptVersion` and `schemaVersion`; an unchanged hash is skipped (有 diff) |
| `generated_at` | timestamptz       | default `now()`                                                                                                                                        |

## Link tables (`0003_links.sql`)

The relation step (關聯資訊) writes these ahead of time, so page generation and query serving read a ready-made graph. Two enums back them:

- `found_by` = `('keyword', 'similarity', 'llm', 'manual')` — how the link was found, so wrong links can be traced and removed. The relation step records Top-N embedding-similarity links as `similarity`; `llm` is reserved for links Gemma authored. (`similarity` is added to the PoC enum — see [Deltas](#deltas-from-the-poc).)
- `policy_law_relation` = `('reference', 'related')`.

Every link table carries `found_by` and a nullable `score real`, with a uniqueness constraint so re-running the relation step is idempotent. `source_law` and `policy_law` also carry `articles text[]` (migration `0011`): the article codes a keyword link cites, such as `184`, `10-2` (第10條之2) or `3~5` (第3條至第5條); `'{}'` when only the law name is cited.

| Table              | Links              | Unique on                        | Extra                                    |
| ------------------ | ------------------ | -------------------------------- | ---------------------------------------- |
| `policy_law`       | policy ↔ law       | `(policy_id, law_id, relation)`  | `relation` (default `related`)           |
| `policy_policy`    | policy ↔ policy    | `(policy_id, related_policy_id)` | `CHECK (policy_id <> related_policy_id)` |
| `policy_source`    | policy ↔ source    | `(policy_id, source_id)`         |                                          |
| `source_law`       | source ↔ law       | `(source_id, law_id)`            |                                          |
| `source_statistic` | source ↔ statistic | `(source_id, statistic_id)`      |                                          |
| `policy_statistic` | policy ↔ statistic | `(policy_id, statistic_id)`      |                                          |

Together these are the database's record of 公共政策對於所有東西的 relation.

## Search and derived tables

### `chunk` — the only table search runs on (`0004_chunk_search.sql`, changed by plan)

A paragraph of every policy, law article and source. Polymorphic: `owner_type` ∈ `policy | law_article | source`, `owner_id`, no FK. Chunking is **idempotent** — an owner that already has chunks is skipped; re-chunking a changed owner means deleting its chunks first.

| Column             | Type             | Notes                                                                                                                |
| ------------------ | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `owner_type`       | text NOT NULL    | `policy` / `law_article` / `source`; indexed with `owner_id`                                                         |
| `owner_id`         | bigint NOT NULL  |                                                                                                                      |
| `seq`              | integer NOT NULL | order within the owner                                                                                               |
| `source_paragraph` | int / text       | **proposed (plan)** — pointer back to the exact source paragraph (從 paragraph 對回文件 paragraph)                   |
| `text`             | text NOT NULL    | one paragraph (內文切成 paragraph)                                                                                   |
| `embedding_<key>`  | vector(1024)     | one column per embedding model (`embedding_qwen3`, `embedding_gemini2`; migration `0009`), filled by the embed stage |

Indexes:

- `chunk_owner` btree on `(owner_type, owner_id)`.
- `chunk_search` **BM25** via `paradedb (id, (text::pdb.jieba))`, `key_field = 'id'` — the Jieba tokenizer, because the default splits on spaces. Jieba's dictionary is Simplified-trained, so Jieba-vs-`chinese_compatible` is re-tested on real Traditional-Chinese text (plan §storage).
- `chunk_embedding_<key>_hnsw` **HNSW** `vector_cosine_ops` — one per model, built on demand by `pipeline index` (not by a migration), so a bulk embed pays no index maintenance and unused models stay unindexed.

> Retrieval runs BM25 **per owner type** then merges with vector results by reciprocal rank fusion, so law articles (≈99% of chunks) cannot crowd policies and sources out of a single global top-k.

### AI summaries (`0010_ai_summaries.sql`)

AI-written text is kept apart from official text: the crawler's `source.summary` (official title/description) is never overwritten.

- `source_ai_summary(source_id PK → source, summary, input_hash, model, unverified text[], created_at)` — a source's Gemma summary, written when a policy's evidence is too long to summarize in one request.
- `summary_cache(input_hash PK, output, model, created_at)` — memo of every summarization call (hash of prompt version + input): resumable runs, identical inputs paid once.
- `policy.summary_unverified text[]` — numbers in the policy summary that do not appear in the official evidence, kept for review (`source_ai_summary.unverified` is the same for sources).

### `keyword` — bold terms (proposed, plan)

Bold runs pulled from each cleaned document (抓粗體), stored per owner, feeding keyword search and the link step. Separate from `policy.plain_keywords` (free-text keywords on a policy); this is per-document extracted terms.

| Column       | Type            | Notes                               |
| ------------ | --------------- | ----------------------------------- |
| `owner_type` | text NOT NULL   | `policy` / `law_article` / `source` |
| `owner_id`   | bigint NOT NULL |                                     |
| `term`       | text NOT NULL   | the bold run                        |
| `weight`     | real            | frequency / emphasis; nullable      |

Indexes: btree on `(term)` for lookup and on `(owner_type, owner_id)`.

## 人生慘局卡 (`0021_crisis_card.sql`)

A card turns a news story (三立新聞網 `setn` or 公視新聞網 `pts` crawler sources: `source` rows with `is_official = false`) into a second-person trouble on the front and the remedies for it on the back. The pipeline is in `apps/api/src/features/cards/pipeline.ts`.

- `policy_remedy(policy_id PK → policy, summary, channel, domains text[], checked_on)` — how to use a remedy from the curated catalog (`packages/crawler/src/crawler/data/remedies.json`, crawler source `remedies`). The remedy itself is a `policy` row with `measure_type = '救濟管道'`; its `policy_law` rows (`relation = 'reference'`, `found_by = 'manual'`) name the exact articles it rests on, which is what a card cites.
- `crisis_card` — one row per screened story (`source_id` UNIQUE), from screening to review:

| Column | Notes |
| --- | --- |
| `status` | `screened_out` (not a card), `candidate` (screened in, no card yet), `rejected` (by the card step, the checks or a reviewer), `pending_review`, `approved` (served) |
| `life_domain`, `crisis_type` | the two axes; `crisis_type` is A–H (`packages/contracts/src/crisis.ts`) |
| `screening` | the screening model's facts (each with the quote it came from), claims and categories; facts whose quote is not in the story are moved to `droppedFacts` |
| `content_json` | the card as served (`CrisisCard` in the API spec); policy names, links and sources are filled from the database |
| `cited_ids`, `policy_ids` | what the card cites and names, to find cards to rewrite when a law or policy changes |
| `audit`, `audit_status` (`0023`) | the independent audit's findings and verdict (`approved`, `revision_required`, `pending_review`, `rejected`); cleared when the card is written again |
| `issues`, `rejection_reason` | the checks' warnings (or errors, when rejected) and why a card was turned down |
| `screen_model`/`_prompt`, `card_model`/`_prompt` | which model and prompt version produced each step |

## 每日一政策 (`0022_quiz_question.sql`)

A daily scenario question about one policy, with its own feedback card for each option. The pipeline is in `apps/api/src/features/quiz/pipeline.ts`.

- `quiz_question` — one row per selected policy, from selection to review. A partial unique index keeps one question in play per policy (`status <> 'rejected'`).

| Column                           | Notes                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `policy_id`                      | the policy the question is about (`ON DELETE CASCADE`)                                                                               |
| `status`                         | `candidate` (selected, no question yet), `rejected` (by the model, the checks or a reviewer), `pending_review`, `approved` (served)  |
| `life_domain`, `question_type`   | the main 生活領域 (`lifeDomains`) and the type A–D (`packages/contracts/src/quiz.ts`)                                                |
| `policy_status`, `status_as_of`  | 現行, 已通過未施行, 草案, 提案, 討論中 or 已廢止, and the date it was judged                                                         |
| `selection`                      | why the policy was picked: its official documents (count, characters), law links, whether it is a remedy, its domains, the type hint |
| `content_json`                   | the question as served (`QuizQuestion` in the API spec); policy names, links and sources are filled from the database                |
| `cited_ids`, `policy_ids`        | what the question cites and names, to find questions to rewrite when a law or policy changes                                         |
| `issues`, `rejection_reason`     | the checks' warnings (or errors, when rejected) and why a question was turned down                                                   |
| `model`, `prompt`                | which model and prompt version wrote it                                                                                              |
| `audit`, `audit_status` (`0024`) | the independent audit's findings and verdict, as for `crisis_card` (`0023`); cleared when the question is written again              |

## 政策時光機 (`0025_timeline_card.sql`)

- `timeline_card` — one card about one dated event in a law's history, for one policy (a partial unique index keeps one card in play per policy). Columns as for `quiz_question` (`status`, `selection`, `content_json` as `TimelineCard`, `cited_ids`, `policy_ids`, `issues`, `rejection_reason`, `model`, `prompt`) and the audit columns as for `crisis_card`, plus `law_id`, the law whose history the card tells. The history itself is not copied: it is read from the law's `raw_document` (`LawHistories`).

## How tables map to the workflow

| Workflow stage ([workflow.md](workflow.md)) | Tables written / read |
| --- | --- |
| **爬取資訊** (crawl + 洗資料) | writes `raw_document`, `policy`, `law`, `law_article`, `source`, `statistic`, `policy_event` |
| **關聯資訊** (relate) | writes `chunk` (text + `embedding_<key>`), `keyword`, all link tables; sets `policy.short_summary` / `full_summary` and their `summary_input_hash` / `summary_model` |
| **生頁面** (batch generate) | reads everything linked to a policy; writes `generated_page` (gated by `input_hash` diff) |
| **使用者查詢** (online) | reads `chunk` (BM25 + vector), `policy`, `keyword`; serves `generated_page` — never writes |

## Deltas from the PoC

Changes this plan makes to the `pipeline/deploy-embed` schema. Everything else is reused as-is.

| Change | Table | Why | Migration |
| --- | --- | --- | --- |
| Paragraph chunking + back-pointer | `chunk.source_paragraph` (new column); chunks become paragraphs, not 300–500-char slices | Plan: 內文切成 paragraph, 從 paragraph 對回文件 paragraph. PoC `chunk.py` splits by char count and has no back-pointer | `0006` + rewrite `pipeline/chunk.py` |
| AI charts stored with the page | `generated_page.chart_json` (new column) | Plan: 丟給 AI 畫圖表. PoC has no chart column | `0006` |
| Bold-text keyword table | `keyword` (new table) | Plan: 抓粗體，存到關鍵字表. PoC has only `policy.plain_keywords` | `0007` |
| Threads comment fields | `source.meta` (new jsonb column) | Plan stores 板 / author per comment; `source` has no column for them | `0007` |
| Distinguish similarity links | add `'similarity'` to the `found_by` enum | Tell embedding-similarity links apart from Gemma-authored (`llm`) ones | `0007` (`ALTER TYPE found_by ADD VALUE 'similarity'`) |

Proposed migration files:

```text
db/migrations/0006_chunk_paragraph_and_charts.sql   -- chunk.source_paragraph; generated_page.chart_json
db/migrations/0007_keywords_and_source_meta.sql     -- keyword table; source.meta; found_by += 'similarity'
```

Points that are **already aligned** (no change needed): batch generation gated by `generated_page (policy_id, input_hash)`; summaries cached via `policy.summary_input_hash`; precomputed relations in the six link tables with `found_by`/`score`; per-owner-type BM25 + RRF retrieval.

## Open questions

- [ ] **ParadeDB image.** Pick the `db` image that ships `pg_search` + `pgvector` and update `compose.yaml` + the Dokploy deploy. Until then `0001_extensions.sql` fails on stock Postgres.
- [ ] **`source_paragraph` type.** An `int` paragraph index into the cleaned Markdown is simplest; a stable anchor (e.g. a paragraph hash) survives re-cleaning better. Decide before `0006`.
- [x] **Similarity vs LLM links.** Decided: add `'similarity'` to the `found_by` enum (in `0007`), so embedding-similarity links are distinct from Gemma-authored (`llm`) ones. Note: `ALTER TYPE ... ADD VALUE` adds the value but it cannot be _used_ in the same transaction, so `0007` only adds it; the relation step (a later run) is the first to write it.
- [ ] **Threads `meta` vs columns.** `source.meta jsonb` keeps Threads-specific fields out of the shared columns; if 板/author become query filters, promote them to real columns later.
