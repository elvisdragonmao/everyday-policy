# Link tuning measurements

These are measurements of proposed changes to the chosen `bm25` linker. They reuse the link-scoring test collection in `..` (the test set, the judge prompt `j1` and the metrics). The results are recorded in `link-data-plan.md`, under "Tuning measurements".

| File | What | Written by |
| --- | --- | --- |
| `cutoff.json` | Score-cutoff analysis on the judged `bm25` top 10 of `../testset.json`: AUC, linear utility with leave-one-policy-out thresholds, and drops by percentile | `pipeline eval cutoff` (no LLM calls) |
| `chapters_testset.json` | 24 國家施政計畫 chapters, sampled by `md5(source_id:seed)` | first `eval chapters` run, then **never rewritten** |
| `chapters_runs.json` | For each sampled chapter, its plan's top 10 (`plan`) and its own top 10 (`chapter`), with scores | every `eval chapters` run |
| `chapters_qrels.jsonl` | Gemma grades (0–3) of each pooled (chapter, document) pair, judged against the chapter | `eval chapters --judge`, one line appended per judged pair |
| `law_chunks_runs.json`, `law_chunks.json` | `bm25` top 10 on `../testset.json` without and with the law articles chunked (in a rolled-back transaction), and metrics on the shared `../qrels.jsonl` | `pipeline eval laws [--judge]` |
| `chapters.json` | Metrics per list, with bootstrap 95% CI and a paired randomization test, plus the ministries each plan's top 10 names | every `eval chapters` run |

To reproduce:

```
pipeline eval cutoff
pipeline eval laws --model qwen3 [--judge]
pipeline eval chapters            # recomputes from the committed judgments
pipeline eval chapters --judge    # only if the runs pool new pairs
```

In the judge prompt, a chapter stands in for the policy. Its name is "plan name：chapter heading", its agency is the ministry, and its text is the chapter. A chapter's title is taken from its `#` heading, because the crawler's title for a chapter is the plan's file index.
