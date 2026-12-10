# Link-scoring test collection

This directory chooses how Stage 5 (relate) turns chunk similarities into a policy→document link score. It is a small, reproducible IR test collection: fixed queries, pooled candidates, recorded relevance judgments and scripted metrics. The candidate methods and the literature behind them are in [`link-data-plan.md`](../../../../link-data-plan.md#link-scoring--candidate-methods-stage-5).

## Files

| File | What | Written by | Committed |
| --- | --- | --- | --- |
| `testset.json` | the policies (queries), with their own sources' URL and content hash; corpus fingerprint; every parameter | first run, then **never rewritten** | yes |
| `qrels.jsonl` | one relevance judgment per (policy, document) pair: grade 0–3, reason, judge model, prompt version, document URL and content hash | `--judge`, appended as each pair is judged | yes |
| `audit_sample.jsonl` | a seeded sample of judged pairs (up to 15 per grade), **without** grades, for a blind second judge | first run after judging | yes |
| `audit_second_judge.jsonl` | the second judge's grades for the audit sample | the second judge (by hand) | yes |
| `runs.json` | each method's top-10 documents per policy, with scores | every run | yes (for diffing) |
| `results.json`, `results.md` | metrics per method, confidence intervals, significance, judge agreement | every run | yes |

## Procedure

1. **Queries.** Policies are sampled per stratum by `md5(policy_id:seed)`: 30 from 行政院重要政策 and 10 from 新竹市施政計畫, seed 0. 國家施政計畫 is excluded because each of its policies is a whole national yearly plan of about 35 ministry PDFs, so "related document" has no clear meaning for it. A policy's query is the chunks of its own sources, and its candidates are every other chunked source.
2. **Runs.** Each method in `pipeline.relate.METHODS` ranks every candidate. Vector similarity is exact (NumPy, no approximate index) and ties break by source id, so a run is deterministic for a given corpus. BM25 is deterministic only on a freshly rebuilt, one-segment index: pg_search keeps term statistics per segment and counts rolled-back rows until a rebuild. So the eval rebuilds `chunk_search` before ranking (migration `0013`). The first published results came from a 5-segment index; re-run on the rebuilt index, `bm25` moved from 0.841 to 0.829, and the ranking of methods is unchanged.
3. **Pooling.** The union of every method's top 10 per policy is judged (TREC pooling). Every pooled pair is judged, whichever method found it.
4. **Judging.** Gemma (`gemma-4-31b-it`, or `gemma-4-26b-a4b-it` when the first is overloaded; recorded per pair) grades each pair at temperature 0. It sees the policy (name, agency, source titles, first 1,500 characters of its text) and the document (title, category, date, first 1,500 characters). It never sees the method or the matched chunks. The prompt is in `pipeline/relate_eval.py` (`JUDGE_PROMPT`, version `j1`):
   - 3: the document is about this policy itself;
   - 2: same policy issue or goal;
   - 1: same broad field only;
   - 0: unrelated. Similarity that comes only from a shared form, legend or template also counts as 0.
5. **Second judge.** A blind second judge grades `audit_sample.jsonl`. Exact agreement, within-one agreement, quadratic-weighted Cohen's κ and binary (grade ≥ 2) κ are reported in `results.md`.
6. **Metrics.** Each is computed per policy, then averaged. Unjudged documents count as grade 0, and their number is reported.
   - nDCG@10 with linear gain (Järvelin & Kekäläinen, 2002); the primary metric.
   - P@10: share of the top 10 with grade ≥ 2.
   - Recall@10: share of all grade ≥ 2 documents in the pool that appear in the top 10.
   - Noise@10: share of the top 10 graded 0.
   - Confidence intervals: bootstrap 95%, 10,000 resamples of policies, seed 0.
   - Significance: paired randomization (sign-flip) test of each method against the best on nDCG@10, 10,000 permutations, seed 0 (Smucker, Allan & Carterette, CIKM 2007).

## Reproduce

```
pipeline embed --model qwen3                 # the corpus the test set was built on (see testset.json → corpus)
pipeline eval links --model qwen3            # recompute runs + metrics from the committed judgments; no LLM calls
pipeline eval links --model qwen3 --judge    # only if a run pools new pairs (e.g. a new method): judge them
```

`results.json` reports `corpus_matches_testset`. If the chunk text or vectors changed (re-crawl, re-chunk, re-embed), the fingerprint differs. The judgments remain valid as long as the documents' content hashes match. New pooled pairs show up as `unjudged@10` until they are judged.

## Adding a method

1. Add it to `pipeline.relate` (`METHODS` and `rank`).
2. Run `pipeline eval links --judge`. Only its new top-10 pairs are judged, and every method is re-scored on the enlarged pool.

The earlier queries and judgments stay fixed.
