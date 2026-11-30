# The knowledge graph

The system's backbone is a small graph: a handful of **entity** tables (the nouns — policies, laws, sources, statistics) joined by **edge** tables (the verbs — _this policy cites that law_, _this figure came from that report_). Search, page generation and the "show me the supporting laws and numbers" experience all walk these edges, so the graph's **coverage and precision are a first-order concern** — a missing or wrong edge is a missing or wrong answer downstream.

This document is the map: the ERD, what each table holds, and — the part that matters most — **how each edge is created, and how reliable it is**. Row counts are from the development database at the time of writing and are illustrative of _which edges are actually populated today_, not limits.

## ERD

```mermaid
erDiagram
    RAW_DOCUMENT ||--o{ SOURCE : "raw_document_id"
    LAW ||--o{ LAW_ARTICLE : "law_id"
    SOURCE ||--o{ STATISTIC : "source_id (anchor)"
    POLICY ||--o{ GENERATED_PAGE : "policy_id"

    POLICY ||--o{ POLICY_SOURCE : "documented-by"
    SOURCE ||--o{ POLICY_SOURCE : "documents"
    POLICY ||--o{ POLICY_LAW : "cites"
    LAW ||--o{ POLICY_LAW : "cited-by"
    SOURCE ||--o{ SOURCE_LAW : "names"
    LAW ||--o{ SOURCE_LAW : "named-by"
    SOURCE ||--o{ SOURCE_STATISTIC : "yields"
    STATISTIC ||--o{ SOURCE_STATISTIC : "from"
    POLICY ||--o{ POLICY_STATISTIC : "shows"
    STATISTIC ||--o{ POLICY_STATISTIC : "shown-on"
    POLICY ||--o{ POLICY_POLICY : "from"
    POLICY ||--o{ POLICY_POLICY : "to-related"
    SOURCE ||--o{ POLICY_EVENT : "source_id"
    POLICY ||--o{ POLICY_EVENT : "policy_id (nullable)"
    LAW ||--o{ POLICY_EVENT : "law_id (nullable)"

    RAW_DOCUMENT {
        bigint id PK
        text url
        text source_name
        timestamptz fetched_at
        text raw_text "full extracted text"
    }
    SOURCE {
        bigint id PK
        bigint raw_document_id FK
        bool is_official
        text summary "authored title / blurb"
        text external_id
    }
    LAW {
        bigint id PK
        text moj_pcode
        text name
        text summary
    }
    LAW_ARTICLE {
        bigint id PK
        bigint law_id FK
        text article_no
        text text
    }
    POLICY {
        bigint id PK
        text name
        text agency
        text region
        array plain_keywords
        text short_summary
        text full_summary
        text summary_input_hash
    }
    STATISTIC {
        bigint id PK
        bigint source_id FK
        text name
        numeric number
        text unit
        text period
        text quote "verbatim provenance"
    }
    CHUNK {
        bigint id PK
        text owner_type "policy | source | law_article"
        bigint owner_id "soft ref, no FK"
        int seq
        text text
        vector embedding
    }
    GENERATED_PAGE {
        bigint id PK
        bigint policy_id FK
        jsonb content_json
        jsonb cited_ids
        text input_hash
    }
    POLICY_SOURCE {
        bigint policy_id FK
        bigint source_id FK
        found_by found_by
        real score
    }
    POLICY_LAW {
        bigint policy_id FK
        bigint law_id FK
        policy_law_relation relation
        found_by found_by
        real score
    }
    SOURCE_LAW {
        bigint source_id FK
        bigint law_id FK
        found_by found_by
        real score
    }
    SOURCE_STATISTIC {
        bigint source_id FK
        bigint statistic_id FK
        found_by found_by
    }
    POLICY_STATISTIC {
        bigint policy_id FK
        bigint statistic_id FK
        found_by found_by
        real score
    }
    POLICY_POLICY {
        bigint policy_id FK
        bigint related_policy_id FK
        found_by found_by
        real score
    }
    POLICY_EVENT {
        bigint id PK
        bigint policy_id FK
        bigint law_id FK
        bigint source_id FK
        text stage
        date date
    }
```

> **`CHUNK` is deliberately not wired with foreign keys.** It is the search surface: every policy summary, law article and source text is sliced into `chunk` rows tagged with a _polymorphic_ owner (`owner_type` + `owner_id`). Because the owner can be any of three tables, there is no single FK; resolving a chunk back to its entity is done in code (`search._label`, `search._chunk_to_policy`).

## Entities (the nouns)

| Entity | What it is | Created by |
| --- | --- | --- |
| **raw_document** | One fetched artifact (a PDF, API payload, HTML page) with its full extracted `raw_text` and `fetched_at`. The untrusted raw input. | every crawler loader, at fetch time |
| **source** | A citable thing _derived from_ a raw_document — a report, a bill, a dataset, a policy's origin page. Carries an authored `summary` (its title/blurb). | crawler loaders |
| **law** / **law_article** | A statute and its individual articles (the MOJ 全國法規 corpus — ~1,351 laws, ~47k articles). Reference material shared across the whole system. | `crawler moj-law` |
| **policy** | The central object: one government policy, with `name`, `agency`, keywords, and the Gemma-written `short_summary` / `full_summary`. Starts thin and is enriched by edges. | `crawler ey-policies`, `crawler pilots` (+ `pipeline summarize` fills summaries) |
| **statistic** | One figure (`name`, `number`, `unit`, `period`) with a verbatim `quote` for provenance, anchored to the `source` it came from. | `pipeline stats` (Gemma) and `crawler dgbas-stats` (structured) |
| **chunk** | A 300–500-char search slice of a policy/source/law, with an optional pgvector `embedding`. | `pipeline chunk` (+ `pipeline embed` fills vectors) |
| **generated_page** | The rendered policy page (content + the ids it cited), cached by `input_hash`. Future stage — no rows yet. | `pipeline` page-gen (not built) |

## Edges (the verbs) — how each link is created

Every edge table carries a `found_by` enum — **`keyword`**, **`llm`**, or **`manual`** — recording _how_ the link was made, so a consumer can trust or filter by provenance. Several also carry a `score` (confidence) and `relation` (kind). This is the single most important section: the edges are only as good as the signal that created them.

### policy_source — _"this policy is documented by this source"_

- **Created by:** the crawler loaders (`sources/pilots.py`, `sources/ey_policies.py`) at crawl time, `found_by='manual'`.
- **Signal:** structural, not inferred. A loader _seeds a policy from a known source_ (a pilot programme's page, an EY 重要政策 entry) and writes the edge in the same breath. "Manual" means the source list was curated by a human who wrote the loader, not matched by an algorithm.
- **Reliability:** **high** — this is a provenance fact, not a guess. It is the one edge that is well populated (≈1 per policy) and trustworthy, which is why `search.policy_search` rolls chunk hits up to a policy _through this edge_.

### policy_law — _"this policy rests on / references this law"_

Two creators write this edge, with very different reliability:

1. **`sources/nhi.py` — the per-agency harvest (authoritative).** An agency's policy hub links its governing laws on a 相關法規 / 法案內容 page, each by its canonical **PCode**. `nhi.py` reads that list and joins on `law.moj_pcode`, writing `policy_law` with `found_by='keyword'`, `score=1.0`, `relation='reference'`. This is the regulator's own curated list, so it is **high reliability** — it is how 二代健保補充保險費 links to 全民健康保險法 (PCode `L0060001`), a law name that appears in **none** of the crawled document bodies. See `docs/crawler-architecture.md` for the pattern.
2. **`pipeline link` → `link.link_policies` (keyword, weak).** Scans the policy's assembled text — `name + short_summary + full_summary` plus its attached sources' authored `summary` — and links any law whose **exact full name** appears (longest match at each position, `law_ids_in`). It fires only when thin summary text names a law verbatim, so coverage is sparse. Scanning full source `raw_text` was tried and reverted: incidental mentions in page footers become false links (a health-insurance page matched 遊說法 while _missing_ 全民健康保險法), and keyword matching cannot tell _basis_ from _passing mention_.

- **State:** 3 edges — the two NHI harvest links plus one keyword link (食安法 → its policy).
- **Why `score`:** the NHI harvest sets `score=1.0` to mark its links authoritative; `link_policies` leaves it null. A dedicated `found_by='official'` enum value is still an open question (below) — until then, `score` distinguishes the authoritative links from the keyword guesses.

### source_law — _"this source names this law"_

- **Created by:** `pipeline link` → `link.link_sources`, `found_by='keyword'`.
- **Signal:** keyword, same matcher as above, over a source's authored `summary` (its title/bill name). A bill titled "《食品安全衛生管理法》修正…" links to that law.
- **Reliability:** **moderate for titles, sparse overall** — a title that names its law is a clean signal, but most sources' summaries don't, so coverage is thin (1 edge). This edge is the natural bridge for a _transitive_ policy→source→law path once richer.

### source_statistic — _"this figure was extracted from this report"_

- **Created by:** `pipeline stats` → `stats._insert_stat`, `found_by='llm'`.
- **Signal:** LLM. Gemma reads a 績效報告's number-bearing paragraphs and returns `{name, number, unit, period, quote}`; a row is kept **only if its `quote` appears verbatim in the report** (the anti-hallucination check), then written as a `statistic` plus this provenance edge.
- **Reliability:** **high when present** (verbatim-checked), but **0 rows today** — the two pending reports are blocked by free-tier 503 capacity (see the summaries/stats pipeline). Resumable via `pipeline run-pending`.
- **Note on DGBAS:** `crawler dgbas-stats` writes `statistic` rows anchored directly by `statistic.source_id` and does **not** create a `source_statistic` edge — structured government data is trusted without the verbatim-quote provenance that LLM extraction needs. So a statistic's link to its source lives in _two_ places depending on origin: the FK column (always) and the edge table (LLM-extracted only).

### policy_event — _"this bill/policy reached this legislative stage on this date"_

- **Created by:** `crawler gazette`, `crawler ly-bills`.
- **Signal:** structural, parsed from legislative-gazette XML and LY bill records. Currently attached by `source_id` (with `policy_id` / `law_id` nullable), i.e. events hang off the source that reported them.
- **Reliability:** **high** (parsed from official records), **0 rows today** — no gazette/bills were crawled into this database.

### policy_statistic — _"this figure belongs on this policy's page"_ (designed, unbuilt)

- **Created by:** nobody yet. **0 rows.**
- **Intended signal:** promote a source's statistics to the policy level — either transitively (`policy → policy_source → source → statistic`) or by an explicit relevance judgement — so a policy page can show its headline numbers. The `found_by` / `score` columns are ready for either a derived or an LLM-scored link.

### policy_policy — _"these two policies are related"_ (designed, unbuilt)

- **Created by:** nobody yet. **0 rows.** Self-join (`policy_id` → `related_policy_id`) for a "related policies" feature; awaits a similarity or LLM signal.

## Current state at a glance

| Edge                  | found_by | populated           | reliability           | notes                                                                           |
| --------------------- | -------- | ------------------- | --------------------- | ------------------------------------------------------------------------------- |
| policy_source         | manual   | **yes** (≈1/policy) | high                  | the trustworthy edge; search rolls up through it                                |
| policy_law            | keyword  | some (3)            | high (NHI) / low (kw) | NHI per-agency harvest is authoritative (`score=1.0`); keyword fallback is weak |
| source_law            | keyword  | sparse (1)          | moderate              | clean only when a title names its law                                           |
| source_statistic      | llm      | none (0)            | high when present     | blocked by 503; resumable                                                       |
| statistic→source (FK) | —        | none (0)            | n/a                   | DGBAS = structured, Gemma = verbatim-checked                                    |
| policy_event          | —        | none (0)            | high                  | no gazette/bills crawled here                                                   |
| policy_statistic      | —        | none (0)            | —                     | **designed, unbuilt**                                                           |
| policy_policy         | —        | none (0)            | —                     | **designed, unbuilt**                                                           |

**The headline:** the graph's _structural_ edges (policy_source, policy_event) are reliable. For `policy_law`, the resolution was **not** an LLM linker but the **per-agency harvest** (`sources/nhi.py`): agencies publish their own curated policy→law lists by PCode, so harvesting them gives authoritative links for free — far better than inferring them from prose. The remaining levers are **coverage** (more per-agency parsers → more policies with authoritative law links; see `docs/crawler-architecture.md`) and the two unbuilt edges (policy_statistic, policy_policy) plus generated_page, scaffolding for stages not yet written. An LLM linker remains a possible fallback for policies whose sources have no curated law list, not the primary mechanism.

## Who writes what (code map)

| Table                                           | Written by                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| raw_document, source                            | every `crawler/src/crawler/sources/*.py` loader                              |
| law, law_article                                | `crawler … moj-law`                                                          |
| policy                                          | `sources/ey_policies.py`, `sources/pilots.py`                                |
| policy_source                                   | `sources/ey_policies.py`, `sources/pilots.py`, `sources/nhi.py` (`'manual'`) |
| statistic                                       | `pipeline/stats.py` (Gemma), `sources/dgbas_stats.py` (structured)           |
| source_statistic                                | `pipeline/stats.py` (`'llm'`)                                                |
| policy_law                                      | `sources/nhi.py` (per-agency PCode harvest), `pipeline/link.py` (keyword)    |
| source_law                                      | `pipeline/link.py` (`'keyword'`)                                             |
| policy_event                                    | `sources/gazette.py`, `sources/ly_bills.py`                                  |
| chunk                                           | `pipeline/chunk.py` (text), `pipeline/embed.py` (vectors)                    |
| policy_statistic, policy_policy, generated_page | _not yet written_                                                            |
