# Link Data Plan (關聯資訊)

The **linking** stage of the workflow ([`docs/workflow.md`](docs/workflow.md), the 關聯資訊 column). After the crawler stores policies, sources and their bodies (as Markdown) plus bold keywords, this stage builds the **relations between a policy and everything relevant to it**, so page generation (生頁面) reads a ready-made graph instead of searching the whole corpus.

The defining choice, straight from the workflow: **the query is the policy's own document, not a user's question.** 拿公共政策的文件去 Query → 取出 Top N 相關政策 / 相關文件 → 存 database 公共政策對於所有東西的 relation. The PoC already has a working embedding + BM25 + Gemma stack, but it is wired for _user-query → results_ (the `/search` UI); here we **reuse that tech and redirect it to policy-as-query → link tables.** PoC = tech-stack reference; the workflow drives the shape.

## The flow (from the workflow)

The 關聯資訊 boxes, in execution order:

1. **內文切成 paragraph** — chunk each **prose** source / law-article body **heading-aware and target-sized**: split on Markdown headings into sections, pack paragraphs up to a target, and keep the heading path as metadata (`chunk.heading`), not embedded. Only `mime = 'text/markdown'` sources are chunked — the stats-data sources (raw XML/JSON/CSV) are excluded, since they are not prose and would chunk into gibberish. Noise chunks (a stray page number or lone enumerator the PDF extractor left dangling, fewer than two letter/CJK chars) are dropped unless they are an atomic table/list. Keeps `chunk.source_paragraph` back to the source paragraph. The chunk text is BM25-indexed (`chunk_search`, Jieba — already in the schema).
2. **生總結** — Gemma writes each policy's `short_summary` / `full_summary` (`summarize`). Runs **before** embedding, both because it is part of this flow and so the summary can feed the next step. (The box's **丟給 AI 畫圖表** charts are deferred to the generate stack.)
3. **embedding** — embed every chunk into its per-model column (`embed`, store-only); when the summary-augmentation toggle is on, also embed each doc's summary as an extra doc-level vector.
4. **(index)** — build the HNSW index for the active model's column on demand (`index`; auto-ensured before the similarity search below). Not a workflow box — the setup that makes the vector search fast.
5. **拿公共政策的文件去 Query** — for each policy, use **its own document** (per chunk) as the query.
6. **取出 Top N 相關政策 / 取出 Top N 相關文件（法律、新聞、等）** — retrieve the Top-N related policies and Top-N related documents (laws, sources/news) with BM25 (the `bm25` method, chosen by measurement; see "Link scoring").
7. **存 database：公共政策對於所有東西的 relation** — write every match to the link tables (`found_by='similarity'` + `score`), alongside the deterministic law-name links (`found_by='keyword'`).

(抓粗體 → `keyword` table is already done in the crawler.)

## How this differs from the PoC (the one real gap)

|            | PoC (`pipeline search`)                  | This stack (relate)                                                    |
| ---------- | ---------------------------------------- | ---------------------------------------------------------------------- |
| Query      | a **user question** string               | the **policy's own** text + embedding                                  |
| Candidates | the whole chunk corpus                   | same, **minus the policy's own chunks**                                |
| Output     | ranked hits returned to the `/search` UI | rows written to the **link tables** (`found_by='similarity'`, `score`) |

Retrieval is per-chunk BM25 over the ParadeDB index (BM25 + vector + RRF was measured and lost; see "Link scoring"). The query source, the self-exclusion and the destination are new. The PoC's `link.py` even flagged this: body-text/semantic matches are "left to the embedding linker, a later stage" — **this stack is that stage.**

## Technical decisions (tools — from the PoC stack)

| Concern | Tool / decision | Notes |
| --- | --- | --- |
| Chunking | `pipeline/chunk.py`, **heading-aware + target-sized** | split on Markdown headings into sections and **pack paragraphs up to ~`TARGET` chars** (configurable: `TARGET`/`HARD_MAX`) — not one-sentence (too noisy), not whole-doc (too coarse); tables/lists kept **atomic**, over-long prose hard-split; **prose only** (`mime='text/markdown'`, so raw-data stats sources are skipped) and **noise chunks dropped** (stray page numbers / lone enumerators, unless atomic); the **heading path is kept as metadata** (`chunk.heading`), **not embedded** — the body stays the clean semantic unit (repeated headings would pull vectors toward the title); per-chunk LLM context is the next option if context in the vector is wanted; `chunk.source_paragraph` back-pointer; idempotent |
| Embeddings | **pluggable models, all over HTTP** (`pipeline/embedders.py` registry), stored in **per-model columns** (migration `0009`) | **`qwen3`** — Qwen3-Embedding-0.6B on the local `embed-service` sidecar (`EMBED_ENDPOINT`; CUDA / Apple MPS / CPU); **`gemini2`** — `gemini-embedding-2` on AI Studio (`batchEmbedContents`, `outputDimensionality=1024`, auto-normalized; no `task_type` on this model). Both 1024-d, so both fit pgvector's 2000-d HNSW limit. Texts are embedded **as-is, no task instruction** — linking is symmetric (chunks query chunks). Each model writes `chunk.embedding_<key>`; embed is **store-only** and resumable (NULL rows only, commit per batch). Adding a model = one registry entry + one `ADD COLUMN`. `--model` / `EMBED_MODEL` picks the column |
| Vector search | **pgvector HNSW**, cosine, **one index per model, built on demand** (`chunk_embedding_<key>_hnsw`) | `pipeline index` / auto-ensured by `similar`, `eval` and (later) `relate`; queries use `hnsw.iterative_scan = strict_order` so filtered searches (exclude own owner, same-pool comparison) still return k rows |
| Keyword search | **ParadeDB `pg_search` BM25 + Jieba** (`chunk_search`) | per-owner-type retrieval so law articles (~99% of chunks) can't crowd out policies/sources |
| Fusion | **reciprocal rank fusion** (k=60), drop the RRF floor | `pipeline/search.py` (`reciprocal_rank_fusion`, `drop_rrf_floor`) |
| Law-name linking | `pipeline/link.py`, deterministic **full-name** match | authoritative links, `found_by='keyword'`; kept alongside the similarity links |
| Summaries / charts / (page gen) | **Gemma 4 31B** via Google AI Studio REST (`pipeline/gemma.py` `generate`, built in Stage 2 for the eval questions) | model `gemma-4-31b-it` (`GEMMA_MODEL`), **30 req/min, 10K tokens/min**, retry on 429/5xx, key `GOOGLE_AI_STUDIO_KEY` |

Everything above is already written in the PoC on `pipeline/deploy-embed` **except** the policy-as-query relate step. Reuse those modules; add `relate.py`.

## Relation building — the new piece (`pipeline/relate.py`)

Per policy:

1. **Gather the policy's document** = the chunks of its own sources (`policy_source` rows not found by `similarity`/`llm`). Their text is the query.
2. **Query per chunk** (decided). Run a retrieval for **each** of the policy's chunks (one query per paragraph) and aggregate candidate scores up to their owner — the modern RAG / multi-vector approach (ColBERT-style late interaction / max-sim), which keeps a long, multi-topic policy's distinct paragraphs from being averaged into one blurred vector. Mean-pooling the whole policy into a single query vector is cheaper but dilutes recall, so it is rejected.
3. **Retrieve candidate chunks with BM25**, the top 1,000 per query chunk. This is the `bm25` method, chosen by measurement (see "Link scoring" below); BM25 + vector RRF was measured and scored lower. Embeddings are not used by `relate`.
4. **Exclude the policy's own chunks/owner** from the candidates.
5. **Roll chunk hits up to their owner.**
   - A document scores Σ over query chunks of BM25(its best chunk) / BM25(best chunk overall). The stored `score` divides that by the number of query chunks, so it lies in [0, 1] and compares across policies.
   - Another policy scores the best score among its own sources. This policy↔policy rule was not measured separately.
   - Keep the **Top-N per type**: 10 documents and 5 policies by default (`--top-sources`, `--top-policies`), with no score cutoff yet. These are parameters, tuned later.
6. **Write link rows** with `found_by='similarity'` and `score`. A run is a **refresh** per policy: links that no longer rank are removed and scores are updated, while `manual`, `keyword` and `llm` rows are never touched. The run commits per policy, so an interrupted run keeps its progress. Rows go to:
   - related policies → `policy_policy`
   - related laws → `policy_law` (relation `related`); not built this round, because there are no `law_article` chunks
   - related sources/news → `policy_source`
7. **Deterministic law-name links (Stage 4, built; `pipeline link`).** `link.py` scans every source's official title and cleaned Markdown body for full law names from the `law` dictionary and writes `source_law`. A policy gets `policy_law` (relation `reference`) for every law named in its name or its sources. Both carry `found_by='keyword'`. This is the **source↔law** relation, beyond the policy-centric similarity links. It is built and kept even though no law data is loaded this round (the `law` table is empty, so no links form yet), the same way `html.to_markdown` is kept as a contract: the mechanism is ready for when the laws stack lands. Similarity links add the semantic layer on top.

   **Articles.** The articles cited right after a name are stored on the link (`articles text[]`, migration `0011`), and a policy's link carries the union over its sources. The codes are:
   - `184` for 第184條;
   - `10-2` for 第10條之2 or 第10-2條;
   - `3~5` for 第3條至第5條.

   Chinese numerals are converted, so 第一千零八十五條 becomes `1085`. 項/款/目 and 前段/後段/但書 qualifiers are parsed but not stored; lists joined by 、/及/與 are followed. The laws stack can resolve these codes to `law_article` rows later.

   **Prior art.** The citation grammar and the excluded-terms technique follow g0v's 法規亦毒氣 ([laweasyread-front](https://github.com/g0v/laweasyread-front), `LER.back.js`, by kong0107). They are reimplemented here and credited, not copied: its licence adds a public-issue-stance clause to MIT. Its alias list (勞基法 → 勞動基準法) carries no licence, so aliases are skipped for now and only official full names match.

   **Matching rules**, all mechanical:
   - Full dictionary names only; no abbreviations this round.
   - Leftmost-longest, with excluded terms ranked together with the names (`EXCLUDED`: 憲法法庭, 憲法訴訟, 國民法官, 國民法治). An excluded term consumes its span, so 「憲法法庭」 does not link 憲法; a longer law such as 憲法訴訟法 still wins.
   - PDF line wraps are closed in the matcher's working copy only (「個 人資料保護法」), and full-width forms are normalized. Stored text is never changed.
   - Names under 4 characters (民法, 刑法, 銀行法) occur inside other words and names (國民法治, 移民法), so they need a citation marker:
     - an opening quote right before them (《民法》, 「民法繼承編」); or
     - an article reference right after them (民法第184條), with the character before not able to end a longer word: no CJK character, or a citation verb or conjunction (依, 據, 及, 與, 修正…).
     - So 依入出國及移民法第3條 does not link 民法; a missed link is preferred over a wrong one.
   - AI summaries are never scanned.

   A run is a **refresh**: keyword links no longer supported by the text are removed. `manual`, `similarity` and `llm` links are never touched.

   **Why bodies, not titles only (changed from the PoC):** the PoC scanned titles only, because full HTML pages carried .gov.tw footer links (遊說法, 公益揭弊者保護法). Every such mention in today's cleaned Markdown is real content (16 checked, Dec 2026).

   **Probe on the real corpus:** a rolled-back run, with the 932 names the corpus itself quotes in 《》/「」 standing in for the law table. Nothing persisted.
   - 5,500 source→law links over about 1,040 documents, in 4 s.
   - 408 of those links carry article numbers. 15 random article parses were all correct, e.g. 第43條、第43條之1及第43條之2 → `43, 43-1, 43-2` and 第五條與第十五條第一項第九款 → `5, 15`. All 10 sampled unquoted short-name matches through the article rule were real (依預算法第29條, 刑法第100條).
   - 2,732 matches are unquoted mentions that a quotes-only rule would miss. A random 15 were all genuine (恪遵公共債務法, 依食品安全衛生管理法規定…), as were a random 12 of the 481 short-name matches (「羈押法」, 「民法」部分條文修正草案).
   - 國家施政計畫 policies inherit a median of 64 laws each from their ~35 ministry documents. That is faithful, but too broad to list as-is on a page; ordering or grouping them is page generation's job.

8. **Event links (built; `pipeline link-events`).** The crawler stores each 行政院院會決議 (stage 院會決議, 500) and each 施政方針與報告 PDF (stage 施政報告, 122) as a `source` plus one dated `policy_event` anchored only to that source, since it cannot know at crawl time what the event is about. Without a `policy_id` no event reached any policy page's 方案 timeline. `link_events.py` fills in `policy_id` and `law_id`. A timeline event claims that "this policy reached this stage on this date", so the rules favour precision:
   - **Title only.** The event's subject is its official title (`source.summary`). Bodies are never scanned. A general 施政報告, 施政方針 or 總預算案報告 covers every ministry, so it links to nothing. A 專案報告 on one plan links to that plan.
   - **Policy by name.** A national policy matches if its name without the slogan after a dash occurs in the title, or if the title without bracketed years occurs in its name. Both sides are normalized first: NFKC; spaces, quotes and middle dots dropped; 台 → 臺; 第三期 → 第3期; 2.0版 → 2.0. Commas are not split on, because 落實居住正義，… would otherwise reduce to a generic phrase. Names under 5 characters do not match.
   - **Policy by law.** A policy whose name names a law (修正《財政收支劃分法》) matches an event whose title names the same law.
   - **Versions must agree.** A title that names a version or phase (第二期, 2.0) does not match a policy without it. 投資青年就業方案第二期 does not link the first 投資青年就業方案.
   - **Ambiguity links nothing.** A key shared by several policies links none of them. 前瞻基礎建設計畫 is the core of nine policies, and 產業創新條例 is amended by four.
   - **`law_id`** is set when the title names exactly one law. It uses the `pipeline link` matcher.
   - **One row per (event, policy).** An event about two policies becomes two rows that share stage, date and source. The run is a refresh keyed by (stage, date, source_id): re-runs never duplicate rows, and a link that no longer holds is undone. The crawler dedupes a source-only event by (stage, date, source_id), so a re-crawl finds the linked rows instead of adding an unlinked copy.

   **First run (Dec 2026).** 94 of 622 events got a policy (91 院會決議 and 3 施政報告), and 16 got a law. 73 policies now have at least one event, up from 0. Of 22 links checked against the source text, all were about the linked policy. Two kinds are borderline:
   - 10 「因應國際情勢…特別條例工作項目」 reports, linked through the law to 修正《因應國際情勢…特別條例》. They report on carrying out the amended act, not on the amendment itself.
   - The March 2025 財劃法 覆議案報告, linked to the November 2025 財劃法 amendment policy. It is an earlier step in the same law's dispute.

   Known misses include fuzzy titles such as 公部門AI人才培育加速智慧政府創新應用 against 公部門AI人才培育與智慧政府, and 三 written for 3 (投資臺灣三大方案). Page generation reads `policy_event WHERE policy_id = $1`, so it needs no change.

**Optional precision pass (reserved, decided).** Found links are `found_by='similarity'`. If they are noisy, add a **Gemma relevance re-rank/judge** over the top candidates and mark the links it confirms `found_by='llm'`. Not built initially — reserved for when precision needs it.

Together these are the workflow's 公共政策對於所有東西的 relation.

## Link scoring — candidate methods (Stage 5)

Step 5 above ("roll chunk hits up to their owner") is where most of the risk is. The Stage 2 eval found that 46% of sampled chunks have a near-copy (cosine ≥ 0.95) elsewhere, and 12.5% of chunks are exact copies (form legends, KPI table headers). So a document can look related only because it shares a form. Template text stays in the data (see Settled decisions). The scoring has to cope with it, so the method is chosen by measurement, not by intuition.

Notation:

- **The query.** A policy _P_ is represented by the chunks of its own sources, written _Q_. Candidates are all other chunked sources.
- **Similarity.** _s(q, c)_ is the cosine similarity of the chunk embeddings.
- **Exact search.** Similarities are computed exactly in NumPy, with no approximate index, so the evaluation has no ANN noise.

| Key | Method | Document score | From existing practice |
| --- | --- | --- | --- |
| `maxp` | Best single chunk pair | max over *q*∈*Q*, *c*∈*D* of _s(q,c)_ | MaxP passage aggregation — Dai & Callan, SIGIR 2019; passage-level evidence — Callan, SIGIR 1994 |
| `meanpool` | One averaged query vector | max over *c*∈*D* of _s(mean(Q), c)_ | Single-vector (mean-pooled) query, the baseline the plan rejected; kept here to check that decision |
| `maxsim` | Late interaction | mean over _q_ of max over *c*∈*D* of _s(q,c)_ | ColBERT MaxSim — Khattab & Zaharia, SIGIR 2020, with chunks as the units |
| `maxsim_idf` | Late interaction, down-weighting repeated chunks | Σ _w(q)_ · max _s(q,c)_ / Σ _w(q)_. Here _w(q)_ = log((N+1)/df(q)) / log(N+1): df(q) is the number of documents holding a near-copy of _q_ (cosine ≥ 0.95), and N is the number of documents | Inverse document frequency — Spärck Jones, 1972, applied to near-duplicate chunks. Near-duplicate detection — Broder, 1997; Manku et al., WWW 2007 |
| `bm25` | Keyword late interaction | Σ over _q_ of BM25(_q_, best chunk of _D_) / BM25(_q_, best chunk overall) | BM25 (IDF built in) over Jieba tokens. Max-normalised CombSUM — Fox & Shaw, 1994; Lee, SIGIR 1997 |
| `hybrid` | Fusion | RRF (k = 60) of the `maxsim_idf` and `bm25` rankings | Reciprocal Rank Fusion — Cormack, Clarke & Büttcher, SIGIR 2009 |

The literature cannot set these values; they are fixed parameters, recorded in the test set:

- near-copy threshold τ = 0.95, the same value the chunk eval uses;
- BM25 candidate depth: 1,000 chunks per query chunk;
- pool depth: 10.

**How a method is chosen** (`pipeline eval links`; files in [`packages/pipeline/evals/relate/`](packages/pipeline/evals/relate/)):

1. **Test set.** A fixed, seeded sample of policies, stratified by group:
   - 30 from 行政院重要政策 and 10 from 新竹市施政計畫.
   - 國家施政計畫 is excluded: each of those "policies" is a whole national yearly plan of about 35 ministry PDFs, so "related document" is not well defined for it.
2. **Pooling.** The top 10 documents from every method are pooled and judged, the standard TREC procedure. Pooled documents that no method would otherwise have ranked are judged too, so no method is favoured.
3. **Judgments.** Gemma grades each (policy, document) pair 0–3 on a fixed rubric, in the UMBRELA style of LLM relevance assessment (Upadhyay et al., 2024; Thomas et al., SIGIR 2024). The judge sees only the policy and the document's own text, never the method or the matched chunks. Sharing a form or template alone counts as unrelated.
   - Every judgment is stored with its reason, the judge model and the prompt version.
   - A random sample is graded independently by a second judge (Claude), blind to Gemma's grades, and agreement is reported.
   - The judgments are committed, so a re-run recomputes every score without any LLM call.
4. **Metrics.**
   - nDCG@10 (graded relevance; the primary metric);
   - P@10 (grade ≥ 2);
   - pooled recall@10;
   - noise@10 (share of grade-0 documents in the top 10).
   - Per-policy scores are averaged, with bootstrap 95% confidence intervals. Each method is compared with the best by a paired randomization test (Smucker, Allan & Carterette, CIKM 2007).
   - If two methods are statistically tied, the simpler one is preferred.

**Result (Dec 2026, Qwen3, corpus `51a1ba9b65dd082a`; full table in [`results.md`](packages/pipeline/evals/relate/results.md)).** 803 pooled pairs, all judged.

| Method       | nDCG@10 (95% CI)    | P@10  | Noise@10 | p vs `bm25` |
| ------------ | ------------------- | ----- | -------- | ----------- |
| `bm25`       | 0.841 (0.807–0.873) | 0.647 | 0.092    | —           |
| `hybrid`     | 0.808 (0.762–0.850) | 0.590 | 0.110    | 0.031       |
| `maxsim_idf` | 0.728 (0.666–0.788) | 0.525 | 0.147    | < 0.001     |
| `maxsim`     | 0.728 (0.666–0.788) | 0.525 | 0.147    | < 0.001     |
| `meanpool`   | 0.714 (0.654–0.775) | 0.515 | 0.160    | < 0.001     |
| `maxp`       | 0.631 (0.553–0.705) | 0.412 | 0.240    | < 0.001     |

- **Chosen: `bm25`.** It is best on every metric, and every other method is significantly worse (p < 0.05). Relate builds its document links with it.
- `maxp` is the worst and the noisiest: one shared template chunk is enough to rank a document first. This confirms the Stage 2 concern.
- The near-copy IDF weight changed nothing (`maxsim_idf` = `maxsim`). Embedding late interaction still carries template similarity that BM25's term IDF does not. Fusing it into `hybrid` pulls BM25 down.
- On the 新竹市 stratum every method except `maxp` scores about 0.95, because the same department's plan from other years is easy to find. The methods differ on 行政院 policies: `bm25` 0.806, `hybrid` 0.761, `maxsim` 0.654.
- **Judge agreement.** The blind second judge (Claude, 60 pairs) agrees with Gemma within one grade on 95% of pairs; quadratic-weighted κ = 0.66; for relevant/not relevant κ = 0.63. Disagreements go both ways: Claude gave fewer 3s and more 1s for whole-government 施政報告.
- **Caveat.** The test set holds no 國家施政計畫 policies, and only document links (`policy_source`) were evaluated. Policy↔policy links reuse the same scorer and are not separately measured.

**Build (Dec 2026, `pipeline relate`).** All 448 policies were built from 15,246 query chunks in 32 minutes. The run wrote 4,480 `policy_source` and 2,240 `policy_policy` similarity links.

**Spot check.** I read 12 random policies outside the test set (6 行政院, 4 新竹市, 2 國家施政計畫), with their top 10 documents and top 5 policies.

- **Strong (5 of 12):** 風力發電, 關稅韌性條例, and three 新竹市 department plans. These link the same policy's other documents, or the same department's plans and reports from other years.
- **Mixed (4 of 12):** the top 1–3 links are right, and the tail falls back to broad documents.
- **Weak (1 of 12):** 青年儲蓄帳戶. All 10 links are whole-government 施政報告 or 教育部 yearly plans, which score grade 1 at best.
- Three patterns remain, all ranking-side (no data is dropped):
  1. **Omnibus tail.** 施政報告 and ministry yearly plans fill the tail for 行政院 policies with few specific matches, because a long document finds a best chunk for almost every query chunk. Both judges graded these 1.
  2. **Table templates.** The table-only 新竹市 plans (殯葬管理所) still rank other departments' plans 4–10, because the shared column headers match.
  3. **Near-duplicate versions.** A 草案版 and a 核定版 of the same yearly plan are separate sources, so both take a slot, among documents and among related policies.
- Candidate fixes, each to be measured on the eval before adoption:
  - a score cutoff (measured below: rejected);
  - collapsing 草案/核定 versions (not yet measured);
  - for the national-plan policies, linking per ministry chapter rather than per policy (measured below: much better; built as `pipeline relate --chapters`).

**Tuning measurements (Dec 2026).** Both are scripted and reproducible: `pipeline eval cutoff` and `pipeline eval chapters`, with outputs and judgments in `packages/pipeline/evals/relate/tuning/` (see its README).

- **Score cutoff: rejected.** It was measured on the 400 judged `bm25` top-10 links of the link-scoring test set, with no new judging.
  - The stored score barely separates relevant (grade ≥ 2) from other links: AUC 0.55. Score relative to the policy's best link reaches 0.63, the same as rank position.
  - Threshold choice used linear utility, as in the TREC Filtering track: +2 per kept relevant link and −1 per other kept link, or +1/−1. Under leave-one-policy-out, the best threshold is "no cutoff" for both the absolute and the relative score. With +1/−1 weights a cutoff makes things worse.
  - The low end isn't the noise. Dropping the lowest 10% by score removes 31 relevant links and 9 others.
  - The reason: the score is normalised per query chunk by that chunk's best match, so it ranks within a policy but is not comparable across policies. Policies with a higher top score even have slightly lower P@10 (r = −0.35).
  - The omnibus tail needs a different signal than this score.
- **Per-chapter linking for 國家施政計畫: much better.** The test set is 24 chapters sampled by `md5(source_id:seed 0)` from the 591 chapters of the 18 plans. Each chapter's top 10 is compared with its plan's top 10 (today's links), both judged against the chapter by the same Gemma judge and rubric (`j1`). The pool is 467 pairs, all judged.

  | List                    | nDCG@10 (95% CI)    | P@10 | Noise@10 |
  | ----------------------- | ------------------- | ---- | -------- |
  | Chapter's own top 10    | 0.975 (0.963–0.984) | 0.90 | 0.03     |
  | Plan's top 10 (current) | 0.104 (0.048–0.167) | 0.03 | 0.81     |
  - The difference is significant: paired randomization p < 0.001.
  - A plan's single top 10 names only 3.9 of its ~33 ministries on average, because the longest chapters (教育部) decide it.
  - What the chapter lists find: 210 of their 240 links are the same ministry's chapter in other years or the other version, 26 are other ministries' chapters, and only 4 are not 國家施政計畫. So per-chapter links give each ministry its own history, but they rarely connect a plan to concrete 行政院 policies.
  - **Built (Dec 2026): `pipeline relate --chapters`.** It writes to a new table, `source_source(source_id, related_source_id, found_by, score)` (migration `0017`). Each row is a directed link from a chapter to a document it found.
    - Why a table and not a `policy_source` column: `policy_source` holds one row per (policy, source), and two chapters of one plan can find the same document with different scores. A source→source link also fits the existing `source_law` / `source_statistic` tables.
    - It uses the same method and exclusions as the eval. The query is the chapter's own chunks, scored by `bm25`. The candidates leave out all sources of the chapter's plan and every non-official source. The stored score is the sum divided by the number of query chunks, as in `relate`. It writes only `similarity` rows and refreshes them, as `relate` does.
    - The plan-level `policy_source` / `policy_policy` links are kept unchanged. Page generation still reads them.
    - Run: 591 chapters, 9,650 query chunks, about 8 minutes. It wrote 5,910 links, 10 per chapter, with scores from 0.27 to 1.0.
    - What the links point to: 5,266 (89%) are the same ministry's chapter in other years or the other version, 572 are other ministries' chapters, and 72 are 行政院施政方針 and 施政報告. None point to 行政院重要政策 or 新竹市 documents. Only 18 chapters link a document outside the national plans. The same-ministry count is by name, so a renamed ministry (農委會→農業部) counts as another ministry.
    - Spot check of 10 random chapters (財政部, 農委會, 教育部, 主計總處, 交通部, 文化部, 勞動部, 衛福部, 內政部, 原能會): each chapter's first link is its other version of the same year (score 0.98–1.0). The rest are the same ministry's chapters from neighbouring years, nearest years first.
  - Caveat: the judge's agreement was audited on 行政院 and 新竹市 pairs, not on these chapter pairs.

## Summaries (生總結, Gemma)

The workflow's **生總結** = summary _generation_ (not 生頁面 page generation, which is the next stack).

- **Summaries** (`summarize.py`, built in Stage 3): `short_summary` (≤40 字) + `full_summary` (≤300 字) per changed policy, skipped when `summary_input_hash` (hash of the evidence) is unchanged; `short_summary` is what search matches, `full_summary` feeds the TL;DR.
  - **Evidence** = the policy's linked sources' official Markdown, each labelled with its official title.
  - **Layered when long.** The free tier caps input at **16,000 tokens/min per Gemma model** (measured from a 429; ~1.38 chars/token), so one request carries ≤ ~14k tokens. If the evidence fits, the policy summary is written **directly from the official text**. Otherwise each source is summarized (`source_ai_summary`); a long source is cut into sections on paragraph boundaries, the sections are summarized, and those summaries are merged. The policy summary is then written from its sources' summaries.
  - **Resumable and deduped.** Every Gemma call is memoized in `summary_cache` (hash of prompt version + input), committed as it lands, so identical inputs are paid once — e.g. a plan's 草案版 and 核定版 sharing a ministry PDF.
  - **Fidelity.** Prompts forbid outside knowledge, require numbers and names exactly as written, and keep 計畫/目標 apart from achieved results. A deterministic **number check** requires every number in a summary to appear in the official text (full-width digits and thousands separators normalized). On a miss Gemma gets one retry naming the numbers; anything still unmatched is stored in `summary_unverified` / `source_ai_summary.unverified` — **flagged for review, never hidden or dropped**. AI text never goes into the crawler's official `source.summary`.
  - **Pacing.** The Gemma client keeps a per-model budget (16k input tokens and 30 requests per minute), sends each call to the model whose budget frees soonest (31B and the 26B MoE), and switches model on 503/timeout.
  - **Cost before running** (`pipeline summarize --dry-run`, Dec 2026 corpus): 448 policies, ~1,800 calls, ~9.1M input tokens, **~4.7 h on the free tier** with no 503s (行政院重要政策 0.3 h, all direct; 新竹市施政計畫 1.2 h; 國家施政計畫 3.3 h, all layered — each is a whole yearly national plan of ~35 ministry PDFs). **Decided: built but not run on the corpus** (time and money); run selectively with `--policy` / `--max-chars` / `--limit`.
- **Summary-augmented embedding (experimental, augmentation only).** Optionally embed each document's AI summary as an **extra doc-level retrieval signal** and fuse it (RRF) with the per-chunk results — strong for _document_-level relatedness, which is what linking wants. **Off by default**, an A/B toggle; raw-chunk retrieval stays the base (a summary embedding reflects Gemma's rephrasing, so it augments, never replaces). `summarize` already runs **before** `embed` in the flow, so turning the toggle on just makes `embed` also embed the summary — no reordering needed. Related pattern: contextual-retrieval / multi-vector summary indexing.
- **Charts (丟給 AI 畫圖表) are deferred to the generate stack** (生頁面) — closer to the page that uses them — so they are out of scope here.

## Data model (already migrated — infra stack)

- `chunk(owner_type, owner_id, seq, source_paragraph, heading, text, embedding_qwen3, embedding_gemini2)` — one `vector(1024)` column per embedding model (migration `0009` renamed the infra `chunk.embedding` → `embedding_qwen3`, added `embedding_gemini2`, and dropped the always-on HNSW index); per-model HNSW indexes are built on demand; BM25 `chunk_search` (Jieba).
- Link tables `policy_policy`, `policy_law`, `policy_source`, `source_law`, `source_statistic`, `policy_statistic`, `source_source` (migration `0017`; directed, for per-chapter links) — each with `found_by` (`keyword` | `similarity` | `llm` | `manual`) + `score real`.
- `policy.summary_input_hash` / `summary_model`; `generated_page.chart_json`.

## Pipeline stages (CLI)

Reuse `pipeline/run.py`; the linking run is:

```
pipeline chunk       # paragraph chunks of policy / source / law_article bodies
pipeline chunk --check   # quality gate over the chunked corpus (no writes); exit 1 on failure
pipeline summarize [--dry-run] [--policy ID…] [--max-chars N] [--limit N]   # 生總結 — BEFORE embed
pipeline embed --model M     # fill chunk.embedding_<M> — STORE ONLY, no index, resumable
pipeline index --model M     # setup: build the HNSW index for that model's column (idempotent)
pipeline similar --chunk ID | --text "..."   # inspect: nearest chunks (ensures the index)
pipeline eval chunks --model M [--within M2] # semantic chunk-quality report
pipeline eval links --model M [--judge]      # rank the link-scoring methods on the judged test set (evals/relate/)
pipeline link        # deterministic law-name links (found_by='keyword')
pipeline link-events # policy_event policy_id / law_id from each 院會決議 / 施政報告 title (refresh)
pipeline relate [--policy ID…] [--top-sources N] [--top-policies N]   # bm25 similarity links (found_by='similarity')
pipeline relate --chapters [--policy ID…] [--top-sources N]   # per 國家施政計畫 chapter → source_source
pipeline link-statistics [--policy ID…] [--dry-run]   # policy → statistic-series links (found_by='keyword'; qwen3 sidecar)
```

`summarize` (生總結) runs **before** `embed`: it is part of the 關聯資訊 flow we designed, the summaries are needed regardless (`short_summary` is what search matches), and running it first lets `embed` pick up the summary when the summary-augmentation toggle is on.

**Embed vs. index are separate steps (decided).** `embed` only writes vectors, so a bulk backfill pays no per-row index maintenance and a new experimental model is embedded cheaply. The **HNSW index is a setup step**, built on demand for the one model you are about to search with (`EMBED_MODEL`), ensured by `similar` and the evals before an embedding search (`relate` uses BM25 and needs no vector index). **Unused models stay stored-unindexed** until you point `EMBED_MODEL` at them and run `index` — bounding index build + storage to the model actually in use. (Charts are built in the later generate stack, not here.)

## Statistics links (`pipeline link-statistics`, `link_statistics.py`)

Fills `policy_statistic`, the only numbers page generation may chart. A wrong link is a wrong chart (a fuel-price index on an education page), so the linker is tuned for **precision; no link beats a wrong one**.

- **Data (Dec 2026):** 9,813 `statistic` rows = 362 series from 7 sources — 中央統計 CPI 基本分類 (81 items × index + 年增率, monthly 2023-01…), 失業率 (21 groups), 受僱員工總薪資 (22 industries/sexes), 國民所得 (annual), 家庭收支五等分位 (annual), and two 新竹市 歲入預算結構表 (106, 115 年度; one number per 科目｜column). Series mix annual and monthly periods (`2025`, `202507`, `2025-07`, `2026Ⓟ`).
- **Unit = series** (source, name, unit, region), or for a one-year table its `原預算百分比` column across 科目. Only chart-worthy rows are stored: one granularity (years if ≥ 3 final years, else months — avoids the 年終獎金 spikes in monthly 薪資 and partial-year `Ⓟ` averages), the newest 10 periods; an index (CPI) is linked by its 年增率, other series by their level.
- **Concepts, not free matching.** A short explicit list (`CONCEPTS`: 失業率 [+ 青年 / 中高齡 / 高齡 / 女性 bands], 薪資 [+ 製造業 / 社工 / 教育 / …], 經濟成長 [+ GDP / 人均所得], 家庭所得, 歲入, and a few CPI price items: 物價, 房租, 學雜費, 電費, 水費, 油價…) says which series chart which subject and which words a policy uses for it. Unlisted series (most CPI sub-indices) are never linked. Plain embedding similarity between chunks and series labels was tried first and is useless here: on 448 policies the top matches were noise (新竹市 budget tables matched every 施政計畫, 失業率 age bands matched 長照).
- **Rule** (regions must be equal — the model is not told a figure's region, so a national 失業率 on a 新竹市 page would read as local): link if a concept term is in the **policy name**, or the terms are a **theme of the policy's own text** (≥ 4 hits and ≥ 15 per 10k chars — also keeps the whole-government 施政計畫 out) **and** the name is close to the concept (qwen3 cosine ≥ 0.55; ≥ 0.65 for a CPI price item, which fits only when the policy is about that cost). Sub-concepts need their parent plus their own recurring words (≥ 2 hits and ≥ 25 % of the parent's). ≤ 3 concepts per policy.
- **Score:** per concept (name cosine, +0.3 for a name hit), distinct per policy; each row adds a recency offset < 0.001, rows interleaved period-major, so `ORDER BY score DESC` reads the best concept first, newest period first.
- **Result (local DB):** 16 / 448 policies linked, 134 rows, 24 concept links. Hand-judged (31 policies): all 24 links on the 16 linked policies correct; 10 plausible-looking rejects (智慧電表/智慧電網/節電 ← 電價 wording, 職災保險 ← 投保薪資, 所得稅 ← 薪資所得, 移工薪資門檻, 週休二日 加倍工資, 原鄉健康 ← 菸, 芬普尼 ← 雞蛋, 10大政策 ← 教師 as a 教育業 sub-band) — all correctly rejected. Known misses (recall, by design): 推動社會住宅 / 青年婚育租屋 ← 房租 (name cosine 0.60 / 0.649), 國家發展四年計畫 ← 經濟成長 (0.54), 玉山計畫 ← 薪資 (0.52), 新竹市 勞工處 ← national 失業率 (region).
- Idempotent: re-running replaces only `found_by='keyword'` rows in `policy_statistic` (`relate._replace` with a `found_by`), `statistic` is never modified.

## Chunk-quality guards

The goal of a chunk: it **represents one part of its document** — specific, not blurred across topics, not noise. Guarded in layers, so expanding sources/formats later trips an alarm instead of silently degrading retrieval:

| Layer | When | What it checks | Where |
| --- | --- | --- | --- |
| **Invariants** (built) | CI, every test run | over a varied corpus (headed reports, tables, lists, long prose, PDF noise, mixed CJK/Latin): every chunk is non-empty, ≤ `HARD_MAX` unless atomic, not noise, heading kept out of the body; **no real block lost, reordered or duplicated**; deterministic | `quality.chunk_violations`, `tests/test_chunk_quality.py` — add new tricky shapes to its `CORPUS` |
| **Corpus health** (built) | after each `pipeline chunk` | no chunk from a non-`text/markdown` source; no owner over `MAX_CHUNKS_PER_OWNER` (2000; a full 施政報告 is ~670, the leaked CPI XML was ~11k); invariants on every edge chunk | `quality.health`, `pipeline chunk --check` |
| **Semantic** (built, Stage 2) | after `pipeline embed`, a report (thresholds set once baselines exist) | on a deterministic sample of ≥80-char chunks: **specific** → _self-retrieval@k_: Gemma writes one question each chunk answers (cached in `.cache/`, so every model gets the **same** questions), the question is searched against the corpus — recall@1, recall@k, MRR@k, plus the misses to read; **not blurred** → _cohesion_: mean pairwise cosine of the chunk's sentences, reported as **lift over a cross-chunk baseline** (absolute cosines differ by model); **not noisy** → share of sampled chunks with a near-duplicate (≥ 0.95 cosine) + the corpus exact-duplicate rate. `--within M2` restricts sample and search pool to chunks both models embedded — a fair model comparison | `evaluate.py`, `pipeline eval chunks` |
| **LLM judge** (optional, periodic) | on demand, not a CI gate (non-deterministic, costs tokens) | Gemma scores a sample on a rubric: coherent, self-contained, specific — yes/no + why | opt-in flag on `pipeline eval chunks` (planned) |

## Stage 2 findings (embed)

- **AI Studio free tier is not enough for a full Gemini backfill.** `gemini-embedding-2` counts **every text in a batch as one request**: 100/min and about 1,000/day per project on the free tier, so ~30.7k chunks would take about a month. With billing it is a few dollars (~15M tokens). Until then Gemini embeds subsets (probes, same-pool comparisons), and the full corpus uses Qwen3.
- **First model comparison** (`pipeline eval chunks --within`, same 500-chunk pool — all 行政院重要政策, the first ids — same 30 chunks, same Gemma questions):

  | model   | recall@1 | recall@10 | MRR@10 | document recall@1 | cohesion lift        |
  | ------- | -------- | --------- | ------ | ----------------- | -------------------- |
  | qwen3   | 0.60     | 1.00      | 0.78   | 0.80              | +0.23 (0.53 vs 0.30) |
  | gemini2 | 0.67     | 0.97      | 0.80   | 0.87              | +0.13 (0.77 vs 0.65) |

  With n=30, a 0.07 gap is two questions: **the models are comparable**, so free, local Qwen3 stays the default. Most misses are rank 2 behind a **sibling chunk of the same document** (its 前言 vs its list item), which is harmless for linking because hits roll up to the document. Lift isn't comparable across models: Gemini's cosines sit in a narrower, higher band.

- **Template boilerplate is 12.5% of chunks.** Exact-duplicate chunk text is concentrated in 國家施政計畫 (3,025 chunks / 563 docs) and 新竹市 plans/reports: form legends (`＊管考方式代碼…` in ~6 formatting variants), the risk-level legend table (113 docs), empty 「無」 tables. They can link plans to each other through shared template text. **Decided: not filtered** — see Settled decisions. Related: pymupdf4llm leaves inline-code backticks (`` `等級` ``) in some PDF text.
- **Local Qwen3 throughput on the dev Mac (M4, 10-core GPU):** about 110–160 chunks/min (~600 chars each), so a full backfill takes **3–4 hours**. Requests of 128 texts beat 32 by ~35% (less padding after length-sorting); fp16 measured no faster on MPS, so the model stays fp32. Embedding resumes, so it can run in chunks of time.

## Scope

- **In scope (關聯資訊):** chunk → **summarize (生總結)** → embed → index → link → relate. The stack **stops at building relations + summaries.**
- **Out of scope here:** **page generation (生頁面)** and charts are the next stack; the online user-query serving loop (使用者查詢) is a separate stack; the Opinion Cluster (各方論點) is out.
- Laws/Threads data isn't loaded (crawler stack), so `policy_law` similarity links only form against whatever `law`/`law_article` rows exist (none this round) — the mechanism is built, the law data arrives later.

## Settled decisions

- **Query per chunk** (not mean-pooled) — modern multi-vector retrieval; see Relation building step 2.
- **Top-N / aggregation / threshold are parameters** — sane defaults for an early sanity check, kept plug-and-play for experiments; real values tuned later.
- **Embedding model is pluggable**, stored in **per-model columns** (`chunk.embedding_<model>`, each its own dim): Qwen3-0.6B default, BGE-M3 drop-in, hosted models swappable. Experiments compare models without re-embedding; `EMBED_MODEL` picks the active column.
- **Embed and index are separate steps.** `embed` is store-only (no index); the HNSW index is a **setup step built on demand** for the active model and ensured before any embedding search. **Indexing of unused models is deferred** — their vectors are kept, but no index is built until that model is the active one.
- **`similarity` for found links; `llm` reserved** for an optional Gemma re-rank.
- **Link scoring is `bm25`**, chosen by measurement over five alternatives (see "Link scoring"). Embeddings are kept for evaluation and future experiments, not used by `relate`.
- **The BM25 index is one segment and is rebuilt before scoring** (migration `0013`, `relate.rebuild_bm25_index`). pg_search computes BM25 term statistics per segment, so the same rows split differently score differently: a parallel rebuild of identical data changed about 3% of top-10 links. Rows inserted by a rolled-back transaction also stay in the statistics until a rebuild, and that doesn't show in the segment count. With the index rebuilt to one segment before scoring, `relate` and the evals are reproducible run to run. The re-run eval on the rebuilt index puts `bm25` at 0.829, still best, with every other method significantly worse.
- **`summarize` (生總結) runs before `embed`** in the flow — summaries are needed regardless and this lets embed use them.
- **Summary-augmented embedding is experimental augmentation** — embed each doc's AI summary as an extra doc-level signal, fused (RRF) with per-chunk retrieval; off by default, raw-chunk stays the base.
- **Relation scope:** policy-centric similarity (`policy_policy`/`policy_source`/`policy_law`) **plus** the deterministic law-name linker for **`source↔law`** (and `policy↔law`), built & kept as a capability even with no law data this round. `source↔statistic` stays authoritative from the crawler.
- **Charts deferred** to the generate stack.
- **Embedding model: Qwen3-Embedding-0.6B** (local sidecar) for the full corpus. It matched Gemini Embedding 2 within noise on the first comparison, and it is free and has no quota. `gemini2` stays in the registry for future comparisons.
- **No template-text filtering.** The database holds official claims and must stay a faithful record of the source documents, so chunking never drops content by a "this looks like boilerplate" heuristic: what counts as template text is arguable, and a wrong call would silently delete an official statement. Repeated form text stays in `chunk`; if it causes spurious links, that is handled where links are judged, not by deleting data.

## Open questions

- **Tune the retrieval parameters** via experiments: Top-N per type and per-chunk score aggregation (max vs sum). A score cutoff on the current score was measured and rejected (see "Tuning measurements").
- **Per-chapter links for 國家施政計畫:** measured as much better; choose the storage (chapter→document link vs a `policy_source` column) before building it.
- **Collapsing 草案/核定 versions:** not yet measured.
- **Law chunks and relate: measured, no detectable effect (Dec 2026).** `pipeline eval laws` ranks the test set with `bm25` before and after chunking the laws (224k `law_article` chunks, 7× the source chunks, inside a rolled-back transaction).
  - The law chunks change about 2.7 of each policy's top-10 links.
  - Quality doesn't measurably change: nDCG@10 is 0.829 without and 0.814 with law chunks (p = 0.42). 行政院 is 0.792 → 0.792 (p = 0.99). 新竹市 is 0.942 → 0.880, but that's 3 worse and 2 better out of 10 policies (p = 0.44).
  - So `pipeline chunk` may run on the laws. Nothing here argues for a separate index.
  - Results are in `evals/relate/tuning/law_chunks.json`.
