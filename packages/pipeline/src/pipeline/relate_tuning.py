"""Measure proposed changes to the chosen `bm25` linker (``pipeline eval cutoff`` / ``eval chapters``).

Both reuse the link-scoring test collection (``evals/relate``: test set, judge prompt ``j1``, metrics)
and write to ``evals/relate/tuning``.

**Score cutoff** (``evaluate_cutoff``, no LLM calls): can the stored link score drop the weak tail
of a policy's top 10? Every link in ``bm25``'s top 10 on the test set is already judged, so the
question is answered from the committed runs and judgments. Reported:

- how well the score separates relevant (grade ≥ 2) from other links (ROC AUC);
- linear utility, as in the TREC Filtering track (Robertson & Soboroff, TREC 2002): each kept
  relevant link gains ``w``, each kept other link costs 1, with ``w`` = 2 (T11U) and 1. The threshold
  is chosen on the other policies and applied to the held-out one (leave-one-policy-out), so the
  result is not tuned on the policy it scores.

**Chapter linking** (``evaluate_chapters``): a 國家施政計畫 policy is a whole yearly plan of ~32
ministry chapters (one source each), so its single top 10 is decided by its longest chapters. The
alternative queries each chapter on its own. A seeded sample of chapters is the test set; for each,
two top-10 lists are pooled and judged against *the chapter*: the plan's list (what the page shows
today) and the chapter's own list. Same judge, rubric and metrics as ``evaluate_links``.

**Law chunks** (``evaluate_law_chunks``): ``pipeline chunk`` also chunks the loaded law articles
(~224k chunks, ~7× the source chunks). Candidates stay sources, but the BM25 index computes term
statistics (IDF, average length) over every chunk, so law text changes source scores. The test
set is ranked by ``bm25`` as the database stands (no law chunks), then again after chunking the
laws **inside the same transaction**, which is rolled back: the database is not changed. Both
rankings run on a freshly rebuilt one-segment BM25 index (migration 0013), so they differ only by
the law chunks; the law chunks only ever enter index files local to the rolled-back transaction. New
pooled pairs are judged into the shared ``qrels.jsonl``; the two runs are compared on the
link-scoring metrics.
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date

import httpx
import numpy as np
import psycopg

from pipeline import gemma, relate
from pipeline.relate_eval import (EVAL_DIR, JUDGE_PROMPT, JUDGE_WORKERS, K, PROMPT_VERSION, RELEVANT,
                                  _append_jsonl, _document_texts, _read_jsonl, _write_json, bootstrap_ci,
                                  document_text, judge, metrics, policy_text, randomization_p)

TUNING_DIR = EVAL_DIR / "tuning"
NATIONAL = "國家施政計畫"
CHAPTER_SAMPLE = 24
UTILITY_WEIGHTS = (2, 1)


def _auc(scores: list[float], positive: list[bool]) -> float | None:
    s = np.array(scores, dtype=float)
    y = np.array(positive, dtype=bool)
    pos, neg = s[y], s[~y]
    if not len(pos) or not len(neg):
        return None
    greater = (pos[:, None] > neg[None, :]).mean()
    ties = (pos[:, None] == neg[None, :]).mean()
    return float(greater + 0.5 * ties)


# ---------------------------------------------------------------- score cutoff


def evaluate_cutoff(conn: psycopg.Connection) -> dict:
    testset = json.loads((EVAL_DIR / "testset.json").read_text())
    runs = json.loads((EVAL_DIR / "runs.json").read_text())["bm25"]
    grades = {(q["policy_id"], q["source_id"]): q["grade"] for q in _read_jsonl(EVAL_DIR / "qrels.jsonl")}

    links: dict[int, list[dict]] = {}
    with conn.cursor() as cursor:
        for policy in testset["policies"]:
            own = [s["id"] for s in policy["sources"]]
            cursor.execute("SELECT count(*) FROM chunk WHERE owner_type = 'source' AND owner_id = ANY(%s)", (own,))
            [queries] = cursor.fetchone()
            ranked = runs[str(policy["id"])]
            top = ranked[0][1] / queries
            # `relate` stores the eval's sum divided by the number of query chunks
            links[policy["id"]] = [
                {"rank": r, "score": s / queries, "relative": (s / queries) / top,
                 "grade": grades.get((policy["id"], d), 0)}
                for r, (d, s) in enumerate(ranked, 1)]
    rows = [link for ranked in links.values() for link in ranked]
    relevant = [link["grade"] >= RELEVANT for link in rows]

    def utility(pids: list[int], key: str, threshold: float, weight: int) -> int:
        return sum((weight if link["grade"] >= RELEVANT else -1)
                   for p in pids for link in links[p] if link[key] >= threshold)

    policies = list(links)
    signals = {}
    for key in ("score", "relative"):
        candidates = sorted({link[key] for link in rows}) + [float("inf")]
        by_weight = {}
        for weight in UTILITY_WEIGHTS:
            def best(pids: list[int]) -> float:
                return max(candidates, key=lambda t: (utility(pids, key, t, weight), -t))
            held_out = sum(utility([p], key, best([q for q in policies if q != p]), weight) for p in policies)
            chosen = best(policies)
            by_weight[str(weight)] = {
                "no_cutoff": utility(policies, key, 0.0, weight),
                "best_threshold_in_sample": None if chosen == candidates[0] else round(chosen, 4),
                "best_in_sample": utility(policies, key, chosen, weight),
                "leave_one_out": held_out,
            }
        thresholds = []
        for q in (10, 25, 50):
            t = float(np.percentile([link[key] for link in rows], q))
            kept = [link for link in rows if link[key] >= t]
            thresholds.append({
                "drop_below_percentile": q, "threshold": round(t, 4),
                "relevant_dropped": sum(1 for link in rows if link[key] < t and link["grade"] >= RELEVANT),
                "other_dropped": sum(1 for link in rows if link[key] < t and link["grade"] < RELEVANT),
                "precision_kept": sum(link["grade"] >= RELEVANT for link in kept) / len(kept),
            })
        signals[key] = {
            "auc_relevant": _auc([link[key] for link in rows], relevant),
            "auc_nonzero": _auc([link[key] for link in rows], [link["grade"] > 0 for link in rows]),
            "median_by_grade": {g: float(np.median([link[key] for link in rows if link["grade"] == g]))
                                for g in range(4) if any(link["grade"] == g for link in rows)},
            "utility": by_weight,
            "thresholds": thresholds,
        }
    top_scores = [links[p][0]["score"] for p in policies]
    precision = [np.mean([link["grade"] >= RELEVANT for link in links[p]]) for p in policies]
    report = {
        "links": len(rows),
        "relevant": int(sum(relevant)),
        "precision_no_cutoff": float(np.mean(relevant)),
        "rank_auc_relevant": _auc([-link["rank"] for link in rows], relevant),
        "signals": signals,
        "corr_top_score_vs_policy_p@10": float(np.corrcoef(top_scores, precision)[0, 1]),
    }
    _write_json(TUNING_DIR / "cutoff.json", report)
    return report


# ---------------------------------------------------------------- chapter linking


_HEADING = re.compile(r"#\s*(.+?)\s*\n")
_MINISTRY = re.compile(r"^(.+?)\s*\d")


def chapter_title(raw_text: str) -> str:
    """A chapter's heading, e.g. ``教育部112 年度施政計畫`` (the crawler's title is the plan's file index)."""

    match = _HEADING.search(raw_text or "")
    return re.sub(r"\s+", "", match.group(1)) if match else ""


def ministry(title: str) -> str:
    match = _MINISTRY.match(title)
    return match.group(1) if match else title


def _national_plans(conn: psycopg.Connection) -> dict[int, dict]:
    with conn.cursor() as cursor:
        cursor.execute(
            """
            SELECT p.id, p.name, s.id, r.url, r.content_hash, r.raw_text
            FROM policy p
            JOIN policy_source ps ON ps.policy_id = p.id AND ps.found_by <> ALL(%s::found_by[])
            JOIN source s ON s.id = ps.source_id
            JOIN raw_document r ON r.id = s.raw_document_id
            WHERE r.source_name = %s
              AND EXISTS (SELECT 1 FROM chunk c WHERE c.owner_type = 'source' AND c.owner_id = s.id)
            ORDER BY p.id, s.id
            """,
            (list(relate.DERIVED), NATIONAL),
        )
        plans: dict[int, dict] = {}
        for pid, name, sid, url, content_hash, raw in cursor.fetchall():
            plan = plans.setdefault(pid, {"id": pid, "name": name, "chapters": []})
            plan["chapters"].append({"id": sid, "title": chapter_title(raw), "url": url,
                                     "content_hash": content_hash})
    return plans


def load_chapter_testset(conn: psycopg.Connection, *, seed: int = 0) -> dict:
    path = TUNING_DIR / "chapters_testset.json"
    if path.exists():
        return json.loads(path.read_text())
    plans = _national_plans(conn)
    chapters = [{"plan_id": p["id"], "plan_name": p["name"], **c} for p in plans.values() for c in p["chapters"]]
    chapters.sort(key=lambda c: hashlib.md5(f"{c['id']}:{seed}".encode()).hexdigest())
    testset = {
        "created": date.today().isoformat(), "seed": seed, "sample": CHAPTER_SAMPLE,
        "population": {"plans": len(plans), "chapters": len(chapters)},
        "parameters": {"k": K, "bm25_depth": relate.BM25_DEPTH, "relevant_grade": RELEVANT,
                       "prompt_version": PROMPT_VERSION},
        "chapters": sorted(chapters[:CHAPTER_SAMPLE], key=lambda c: c["id"]),
    }
    _write_json(path, testset)
    return testset


def _as_policy(chapter: dict) -> dict:
    """A chapter in the judge's policy shape: it is judged as the query."""

    return {"id": chapter["id"], "name": f"{chapter['plan_name']}：{chapter['title']}",
            "agency": ministry(chapter["title"]), "sources": [{"id": chapter["id"], "title": chapter["title"]}]}


def evaluate_chapters(conn: psycopg.Connection, *, run_judge: bool = False, seed: int = 0,
                      client: httpx.Client | None = None, progress: bool = True) -> dict:
    testset = load_chapter_testset(conn, seed=seed)
    plans = _national_plans(conn)
    own, texts = relate.load_policies(conn)

    # The plan's list (all plans, for the coverage figure) and each sampled chapter's own list.
    plan_runs: dict[int, list[tuple[int, float]]] = {}
    for i, (pid, plan) in enumerate(plans.items(), 1):
        queries = [t for c in plan["chapters"] for t in texts.get(c["id"], [])]
        plan_runs[pid] = relate._top(relate.bm25_documents(conn, queries, own[pid]), K)
        if progress:
            print(f"  plan {i}/{len(plans)}", file=sys.stderr, flush=True)
    chapter_runs = {c["id"]: relate._top(relate.bm25_documents(conn, texts[c["id"]], own[c["plan_id"]]), K)
                    for c in testset["chapters"]}
    runs = {"plan": {c["id"]: plan_runs[c["plan_id"]] for c in testset["chapters"]}, "chapter": chapter_runs}
    _write_json(TUNING_DIR / "chapters_runs.json", {
        m: {str(c): [[d, round(s, 6)] for d, s in ranked] for c, ranked in by_chapter.items()}
        for m, by_chapter in runs.items()})

    qrels_path = TUNING_DIR / "chapters_qrels.jsonl"
    qrels = {(q["policy_id"], q["source_id"]): q for q in _read_jsonl(qrels_path)}
    pool = sorted({(c, d) for by_chapter in runs.values() for c, ranked in by_chapter.items() for d, _ in ranked})
    missing = [pair for pair in pool if pair not in qrels]
    by_id = {c["id"]: c for c in testset["chapters"]}
    if missing and run_judge:
        documents = _document_texts(conn, sorted({d for _, d in missing} | set(by_id)))
        for sid, document in documents.items():  # the crawler's title of a chapter is the plan's file index
            if heading := chapter_title(document["text"]):
                document["title"] = heading
        conn.rollback()
        client = client or httpx.Client(timeout=gemma.REQUEST_TIMEOUT)

        def judged(pair: tuple[int, int]) -> dict:
            cid, sid = pair
            prompt = JUDGE_PROMPT.format(policy=policy_text(_as_policy(by_id[cid]), documents),
                                         document=document_text(documents[sid]))
            grade, reason, judge_model = judge(prompt, client)
            return {"policy_id": cid, "source_id": sid, "source_url": documents[sid]["url"],
                    "content_hash": documents[sid]["content_hash"], "grade": grade, "reason": reason,
                    "judge": judge_model, "prompt_version": PROMPT_VERSION}

        with ThreadPoolExecutor(max_workers=JUDGE_WORKERS) as executor:
            futures = [executor.submit(judged, pair) for pair in missing]
            for n, future in enumerate(as_completed(futures), 1):
                try:
                    record = future.result()
                except RuntimeError as error:
                    print(f"  judge failed: {error}", file=sys.stderr, flush=True)
                    continue
                _append_jsonl(qrels_path, record)
                qrels[(record["policy_id"], record["source_id"])] = record
                if progress:
                    print(f"  judged {n}/{len(missing)}", file=sys.stderr, flush=True)

    grades: dict[int, dict[int, int]] = {}
    for (cid, sid), q in qrels.items():
        grades.setdefault(cid, {})[sid] = q["grade"]
    order = [c["id"] for c in testset["chapters"]]
    per_method = {m: [metrics([d for d, _ in runs[m][c]], grades.get(c, {})) for c in order] for m in runs}

    def mean(values: list) -> float | None:
        values = [v for v in values if v is not None]
        return float(np.mean(values)) if values else None

    summary = {}
    for m, rows in per_method.items():
        ndcg = [r["ndcg@10"] for r in rows]
        summary[m] = {"ndcg@10": mean(ndcg), "ndcg@10_ci95": list(bootstrap_ci(ndcg, seed=seed)),
                      **{key: mean([r[key] for r in rows]) for key in ("p@10", "recall@10", "noise@10")},
                      "unjudged@10": int(sum(r["unjudged@10"] for r in rows))}
    summary["chapter"]["p_vs_plan"] = randomization_p([r["ndcg@10"] for r in per_method["chapter"]],
                                                      [r["ndcg@10"] for r in per_method["plan"]], seed=seed)

    # Unjudged coverage: which ministries does a plan's single top 10 speak to?
    titles = {}
    with conn.cursor() as cursor:
        linked = sorted({d for ranked in plan_runs.values() for d, _ in ranked})
        cursor.execute("SELECT s.id, r.source_name, r.raw_text FROM source s JOIN raw_document r "
                       "ON r.id = s.raw_document_id WHERE s.id = ANY(%s)", (linked,))
        for sid, group, raw in cursor.fetchall():
            titles[sid] = ministry(chapter_title(raw)) if group == NATIONAL else group
    coverage = {str(pid): sorted({titles[d] for d, _ in ranked}) for pid, ranked in plan_runs.items()}

    report = {
        "chapters": len(order),
        "pool": {"pairs": len(pool), "judged": sum(pair in qrels for pair in pool),
                 "grades": {g: sum(1 for pair in pool if pair in qrels and qrels[pair]["grade"] == g)
                            for g in range(4)}},
        "methods": summary,
        "per_chapter": [{"chapter": c, "title": by_id[c]["title"], "plan": by_id[c]["plan_name"],
                         **{m: round(per_method[m][i]["ndcg@10"], 3) for m in per_method}}
                        for i, c in enumerate(order)],
        "plan_top10_ministries": coverage,
        "plan_top10_distinct_ministries_mean": float(np.mean([len(v) for v in coverage.values()])),
        "chapters_per_plan_mean": float(np.mean([len(p["chapters"]) for p in plans.values()])),
    }
    _write_json(TUNING_DIR / "chapters.json", report)
    return report


# ---------------------------------------------------------------- law chunks present


def evaluate_law_chunks(conn: psycopg.Connection, model, *, run_judge: bool = False, seed: int = 0,
                        client: httpx.Client | None = None, progress: bool = True) -> dict:
    from pipeline import chunk as chunk_stage
    from pipeline.relate_eval import _read_jsonl as read_jsonl

    testset = json.loads((EVAL_DIR / "testset.json").read_text())
    policies = testset["policies"]
    corpus = relate.load_corpus(conn, model)

    def ranked_all() -> dict[int, list[tuple[int, float]]]:
        out = {}
        for i, policy in enumerate(policies, 1):
            own = {s["id"] for s in policy["sources"]}
            out[policy["id"]] = relate.rank(conn, corpus, "bm25", own)[:K]
            if progress:
                print(f"  ranked {i}/{len(policies)}", file=sys.stderr, flush=True)
        return out

    with conn.cursor() as cursor:
        cursor.execute("SELECT owner_type, count(*) FROM chunk GROUP BY 1")
        before_chunks = dict(cursor.fetchall())
    if before_chunks.get("law_article"):
        raise SystemExit("law articles are already chunked: this eval needs a database without law chunks")
    relate.rebuild_bm25_index(conn)  # reproducible statistics (migration 0013), kept
    conn.commit()
    runs = {"without_laws": ranked_all()}
    # Rebuild again *before* inserting: the law chunks then go into this transaction's own index
    # files, which the rollback below discards. Inserted into the live files instead, rolled-back
    # rows would stay in the BM25 statistics.
    relate.rebuild_bm25_index(conn)
    written = chunk_stage.chunk(conn)  # inside the transaction; rolled back below
    relate.rebuild_bm25_index(conn)  # one segment, as relate scores
    with conn.cursor() as cursor:
        cursor.execute("SELECT owner_type, count(*) FROM chunk GROUP BY 1")
        after_chunks = dict(cursor.fetchall())
    runs["with_laws"] = ranked_all()
    conn.rollback()  # the law chunks never persist
    _write_json(TUNING_DIR / "law_chunks_runs.json", {
        m: {str(p): [[d, round(s, 6)] for d, s in ranked] for p, ranked in by_policy.items()}
        for m, by_policy in runs.items()})

    qrels_path = EVAL_DIR / "qrels.jsonl"
    qrels = {(q["policy_id"], q["source_id"]): q for q in read_jsonl(qrels_path)}
    pool = sorted({(p, d) for by_policy in runs.values() for p, ranked in by_policy.items() for d, _ in ranked})
    missing = [pair for pair in pool if pair not in qrels]
    if missing and run_judge:
        from pipeline.relate_eval import judge_prompt
        by_id = {p["id"]: p for p in policies}
        own_ids = [s["id"] for p in policies for s in p["sources"]]
        documents = _document_texts(conn, sorted({d for _, d in missing} | set(own_ids)))
        conn.rollback()
        client = client or httpx.Client(timeout=gemma.REQUEST_TIMEOUT)

        def judged(pair: tuple[int, int]) -> dict:
            pid, sid = pair
            grade, reason, judge_model = judge(judge_prompt(by_id[pid], documents[sid], documents), client)
            return {"policy_id": pid, "source_id": sid, "source_url": documents[sid]["url"],
                    "content_hash": documents[sid]["content_hash"], "grade": grade, "reason": reason,
                    "judge": judge_model, "prompt_version": PROMPT_VERSION}

        with ThreadPoolExecutor(max_workers=JUDGE_WORKERS) as executor:
            futures = [executor.submit(judged, pair) for pair in missing]
            for n, future in enumerate(as_completed(futures), 1):
                try:
                    record = future.result()
                except RuntimeError as error:
                    print(f"  judge failed: {error}", file=sys.stderr, flush=True)
                    continue
                _append_jsonl(qrels_path, record)
                qrels[(record["policy_id"], record["source_id"])] = record
                if progress:
                    print(f"  judged {n}/{len(missing)}", file=sys.stderr, flush=True)

    grades: dict[int, dict[int, int]] = {}
    for (pid, sid), q in qrels.items():
        grades.setdefault(pid, {})[sid] = q["grade"]
    order = [p["id"] for p in policies]
    per = {m: [metrics([d for d, _ in runs[m][p]], grades.get(p, {})) for p in order] for m in runs}

    def mean(values: list) -> float | None:
        values = [v for v in values if v is not None]
        return float(np.mean(values)) if values else None

    summary = {}
    for m, rows in per.items():
        ndcg = [r["ndcg@10"] for r in rows]
        summary[m] = {"ndcg@10": mean(ndcg), "ndcg@10_ci95": list(bootstrap_ci(ndcg, seed=seed)),
                      **{key: mean([r[key] for r in rows]) for key in ("p@10", "recall@10", "noise@10")},
                      "unjudged@10": int(sum(r["unjudged@10"] for r in rows))}
    summary["with_laws"]["p_vs_without"] = randomization_p([r["ndcg@10"] for r in per["with_laws"]],
                                                           [r["ndcg@10"] for r in per["without_laws"]], seed=seed)
    overlap = [len({d for d, _ in runs["with_laws"][p]} & {d for d, _ in runs["without_laws"][p]}) for p in order]
    same_order = sum([d for d, _ in runs["with_laws"][p]] == [d for d, _ in runs["without_laws"][p]] for p in order)
    report = {
        "policies": len(order),
        "chunks": {"before": before_chunks, "with_laws": after_chunks, "written": written},
        "pool": {"pairs": len(pool), "judged": sum(pair in qrels for pair in pool)},
        "methods": summary,
        "top10_overlap_mean": float(np.mean(overlap)),
        "top10_identical_policies": int(same_order),
        "ndcg@10_by_group": {m: {g: mean([r["ndcg@10"] for r, p in zip(per[m], policies) if p["group"] == g])
                                 for g in ("行政院重要政策", "新竹市施政計畫")} for m in per},
    }
    _write_json(TUNING_DIR / "law_chunks.json", report)
    return report
