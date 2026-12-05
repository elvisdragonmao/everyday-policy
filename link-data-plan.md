# Link Data Plan (關聯資訊)

The **linking** stage of the workflow ([`docs/workflow.md`](docs/workflow.md), the 關聯資訊 column). After the crawler stores policies, sources and their bodies (as Markdown) plus bold keywords, this stage builds the **relations between a policy and everything relevant to it**, so page generation (生頁面) reads a ready-made graph instead of searching the whole corpus.

The defining choice, straight from the workflow: **the query is the policy's own document, not a user's question.** 拿公共政策的文件去 Query → 取出 Top N 相關政策 / 相關文件 → 存 database 公共政策對於所有東西的 relation. The PoC already has a working embedding + BM25 + Gemma stack, but it is wired for _user-query → results_ (the `/search` UI); here we **reuse that tech and redirect it to policy-as-query → link tables.** PoC = tech-stack reference; the workflow drives the shape.

## The flow (from the workflow)

1. **內文切成 paragraph** — chunk each policy / source / law-article body into paragraphs, keeping `chunk.source_paragraph` back to the source paragraph.
2. **embedding、BM25** — embed every chunk (vector(1024)) and index it for BM25; both indexes already exist from the infra migration.
3. **拿公共政策的文件去 Query** — for each policy, use **its own document** (its chunks) as the query.
4. **取出 Top N 相關政策 / 取出 Top N 相關文件（法律、新聞、等）** — retrieve the Top-N related policies and Top-N related documents (laws, sources/news).
5. **存 database：公共政策對於所有東西的 relation** — write every match to the link tables with `found_by='similarity'` + `score`.
6. **丟給 AI 畫圖表，生總結** — Gemma writes each policy's summary and drafts charts from its linked statistics.

(抓粗體 → `keyword` table is already done in the crawler.)

## How this differs from the PoC (the one real gap)

|            | PoC (`pipeline search`)                  | This stack (relate)                                                    |
| ---------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| Query      | a **user question** string               | the **policy's own** text + embedding                                  |
| Candidates | the whole chunk corpus                   | same, **minus the policy's own chunks**                                |
| Output     | ranked hits returned to the `/search` UI | rows written to the **link tables** (`found_by='similarity'`, `score`) |

The retrieval primitives are reused unchanged (BM25 + vector + RRF); only the query source, the self-exclusion, and the destination change. The PoC's `link.py` even flagged this: body-text/semantic matches are "left to the embedding linker, a later stage" — **this stack is that stage.**

## Technical decisions (tools — from the PoC stack)

| Concern | Tool / decision | Notes |
| --- | --- | --- |
| Chunking | `pipeline/chunk.py`, **paragraph-level** | `chunk.source_paragraph` back-pointer (內文切成 paragraph); idempotent (skip owners already chunked) |
| Embeddings | **Qwen3-Embedding-0.6B** via the `embed-service` sidecar (HTTP, `EMBED_ENDPOINT`) | `vector(1024)`, runs locally with no quota; `sentence-transformers` (the `model` extra, CPU torch), a deterministic fake for dev/CI |
| Vector search | **pgvector HNSW**, cosine (`chunk_embedding`) | `pipeline/embed.py` fills `chunk.embedding`; `--rebuild-index` for bulk backfill |
| Keyword search | **ParadeDB `pg_search` BM25 + Jieba** (`chunk_search`) | per-owner-type retrieval so law articles (~99% of chunks) can't crowd out policies/sources |
| Fusion | **reciprocal rank fusion** (k=60), drop the RRF floor | `pipeline/search.py` (`reciprocal_rank_fusion`, `drop_rrf_floor`) |
| Law-name linking | `pipeline/link.py`, deterministic **full-name** match | authoritative links, `found_by='keyword'`; kept alongside the similarity links |
| Summaries / charts / (page gen) | **Gemma 4 31B** via Google AI Studio REST (`pipeline/llm.py` `GemmaClient`) | model `gemma-4-31b-it` (`GEMMA_MODEL`), **30 req/min, 10K tokens/min**, retry on 429/5xx, key `GOOGLE_AI_STUDIO_KEY` |

Everything above is already written in the PoC on `pipeline/deploy-embed` **except** the policy-as-query relate step. Reuse those modules; add `relate.py`.

## Relation building — the new piece (`pipeline/relate.py`)

Per policy:

1. **Gather the policy's document** = its chunks (`owner_type='policy'`, `owner_id = policy.id`): their text (for BM25) and embeddings (for vector).
2. **Build the query** from that document (see open question on pooling).
3. **Retrieve candidates per owner type** (`policy`, `source`, `law_article`) with BM25 + vector, fuse by RRF, drop the floor — reusing `search.py` primitives.
4. **Exclude the policy's own chunks/owner** from the candidates.
5. **Roll chunk hits up to their owner** and keep the **Top-N per type** (N configurable; e.g. Top-5 related policies, Top-10 related documents) above a score threshold.
6. **Write link rows**, idempotent (`ON CONFLICT DO NOTHING`), `found_by='similarity'`, with `score`:
   - related policies → `policy_policy`
   - related laws → `policy_law` (relation `related`)
   - related sources/news → `policy_source`
7. **Keep the deterministic law-name links** (`link.py`, `found_by='keyword'`) as the authoritative layer; similarity links add the semantic ones. A sample of `similarity` links is hand-checked.

Together these are the workflow's 公共政策對於所有東西的 relation.

## Summaries + charts (Gemma)

- **Summaries** (`summarize.py`): `short_summary` + `full_summary` per changed policy, cached by `summary_input_hash` (skip unchanged); `short_summary` is what search matches, `full_summary` feeds the TL;DR.
- **Charts** (丟給 AI 畫圖表): Gemma drafts charts from the policy's linked `statistic` rows; stored in `generated_page.chart_json` and consumed by 生頁面. (Could run in the generate stack instead — see open questions.)

## Data model (already migrated — infra stack)

- `chunk(owner_type, owner_id, seq, source_paragraph, text, embedding vector(1024))` — `chunk_search` (BM25 Jieba), `chunk_embedding` (HNSW cosine).
- Link tables `policy_policy`, `policy_law`, `policy_source`, `source_law`, `source_statistic`, `policy_statistic` — each with `found_by` (`keyword` | `similarity` | `llm` | `manual`) + `score real`.
- `policy.summary_input_hash` / `summary_model`; `generated_page.chart_json`.

## Pipeline stages (CLI)

Reuse `pipeline/run.py`; the linking run is:

```
pipeline chunk       # paragraph chunks of policy / source / law_article bodies
pipeline embed       # fill chunk.embedding via the embed sidecar
pipeline link        # deterministic law-name links (found_by='keyword')
pipeline relate      # NEW: policy-as-query similarity links (found_by='similarity')
pipeline summarize   # Gemma short/full summaries (cached by input hash)
# charts: Gemma from linked statistics -> generated_page.chart_json
```

## Scope

- **Out of scope here:** page generation (生頁面) is the next stack; the online user-query serving loop (使用者查詢) is a separate stack; the Opinion Cluster (各方論點) is out.
- Laws/Threads data isn't loaded (crawler stack), so `policy_law` similarity links only form against whatever `law`/`law_article` rows exist (none this round) — the mechanism is built, the law data arrives later.

## Open questions

- **Policy→query vector:** mean-pool the policy's chunk embeddings into one query vector, or query per chunk and union the candidates? (Pooling is cheaper; per-chunk may recall better for long multi-topic policies.)
- **Top-N and threshold:** how many related policies/documents to keep, and the minimum fused score to drop weak/junk links.
- **`similarity` vs `llm`:** embedding links are `found_by='similarity'`; reserve `found_by='llm'` for an optional Gemma relevance re-rank/judge on the top candidates if precision needs it.
- **Relation scope:** the workflow is policy-centric (policy → everything). Do we also need `source↔law` / `source↔statistic` beyond what the crawler already wrote? (Crawler writes authoritative `source_statistic`; `source_law` could come from the law-name linker on source bodies.)
- **Charts location:** build charts in this stack (so the graph is complete) or defer to the generate stack (closer to the page)?
