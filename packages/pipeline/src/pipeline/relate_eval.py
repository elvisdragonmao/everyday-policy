"""Choose a link-scoring method by measurement (``pipeline eval links``).

The procedure is the standard test-collection method from IR evaluation:

1. **Test set** (``evals/relate/testset.json``): a seeded, stratified sample of policies, written
   once and then reused, so later runs score the *same* queries. It also records the corpus
   fingerprint and every parameter.
2. **Pooling** (TREC): each method's top ``POOL_DEPTH`` documents per policy are pooled, and every
   pooled pair is judged, so no method is favoured by what happened to be judged.
3. **Judgments** (``qrels.jsonl``): Gemma grades each (policy, document) pair 0–3 on a fixed rubric,
   seeing only the two texts — never the method or the matched chunks. Each line keeps the reason,
   the judge model and the prompt version, plus the document's URL and content hash so the labels
   survive a re-crawl. Committed: a re-run recomputes every score with no LLM call.
   A blind second judge grades a seeded sample (``audit_sample.jsonl`` → ``audit_second_judge.jsonl``)
   to measure agreement.
4. **Metrics**: nDCG@10 (primary), P@10, pooled recall@10, noise@10; per-policy, averaged, with
   bootstrap 95% CIs and a paired randomization test against the best method.
"""

from __future__ import annotations

import hashlib
import json
import math
import random
import re
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
from pathlib import Path

import httpx
import numpy as np
import psycopg

from pipeline import gemma, relate
from pipeline.embedders import Model

EVAL_DIR = Path(__file__).resolve().parents[2] / "evals" / "relate"
STRATA = {"行政院重要政策": 30, "新竹市施政計畫": 10}  # 國家施政計畫 excluded: a whole national yearly plan
POOL_DEPTH = 10
K = 10
RELEVANT = 2  # grade at or above which a document counts as relevant (P@10, recall)
EXCERPT = 1500  # characters of each side the judge sees
AUDIT_PER_GRADE = 15
RESAMPLES = 10_000
JUDGE_WORKERS = 6
PROMPT_VERSION = "j1"

JUDGE_PROMPT = """你是政府政策資料庫的相關性評審。請判斷「候選文件」與「政策」的關聯程度，用來決定政策頁面是否把這份文件列為相關資料。

評分標準（0–3）：
3 = 直接相關：文件講的就是這項政策本身，例如同一計畫的內容、執行、成果、預算、檢討，或同一份文件的不同版本。
2 = 相關：文件處理同一個政策議題或目標（相同的措施、對象或要解決的問題），讀者理解這項政策時會想看。
1 = 僅同屬大領域：主題領域相近（例如都談經濟、都談教育），但不是同一個議題。
0 = 無關。
注意：如果兩者相似只是因為共用表格格式、填表說明、代碼說明或公文範本文字，算 0。
請以下方提供的文字為依據判斷。

【政策】
{policy}

【候選文件】
{document}

只輸出一行 JSON：{{"grade": 0到3的整數, "reason": "一句繁體中文理由"}}"""


# ---------------------------------------------------------------- files


def _read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def _append_jsonl(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def _write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


# ---------------------------------------------------------------- test set


_POLICY_SOURCES = """
    SELECT p.id, p.name, coalesce(p.agency, ''), r.source_name, s.id, r.url, r.content_hash, coalesce(s.summary, '')
    FROM policy p
    JOIN policy_source ps ON ps.policy_id = p.id AND ps.found_by NOT IN ('similarity', 'llm')
    JOIN source s ON s.id = ps.source_id AND s.is_official
    JOIN raw_document r ON r.id = s.raw_document_id
    WHERE EXISTS (SELECT 1 FROM chunk c WHERE c.owner_type = 'source' AND c.owner_id = s.id)
"""


def build_testset(conn: psycopg.Connection, corpus: relate.Corpus, model: Model, *, seed: int = 0) -> dict:
    """Sample policies per stratum, deterministically (md5 of id + seed), and record the parameters."""

    with conn.cursor() as cursor:
        cursor.execute(_POLICY_SOURCES + " ORDER BY p.id, s.id")
        rows = cursor.fetchall()
    policies: dict[int, dict] = {}
    for pid, name, agency, group, sid, url, content_hash, title in rows:
        entry = policies.setdefault(pid, {"id": pid, "name": name, "agency": agency, "group": group, "sources": []})
        entry["sources"].append({"id": sid, "url": url, "content_hash": content_hash, "title": title})
    chosen = []
    for group, n in STRATA.items():
        members = [p for p in policies.values() if p["group"] == group]
        members.sort(key=lambda p: hashlib.md5(f"{p['id']}:{seed}".encode()).hexdigest())
        chosen.extend(sorted(members[:n], key=lambda p: p["id"]))
    return {
        "created": date.today().isoformat(),
        "seed": seed,
        "strata": STRATA,
        "excluded": {"國家施政計畫": "each policy is a whole national yearly plan (~35 ministry PDFs); "
                                     "'related document' is not well defined for it"},
        "corpus": {"model": model.key, "fingerprint": corpus.fingerprint,
                   "chunks": len(corpus.chunk_ids), "documents": len(corpus.doc_ids)},
        "parameters": {"methods": list(relate.METHODS), "pool_depth": POOL_DEPTH, "k": K,
                       "near_copy": relate.NEAR_COPY, "bm25_depth": relate.BM25_DEPTH, "rrf_k": relate.RRF_K,
                       "relevant_grade": RELEVANT, "excerpt_chars": EXCERPT, "prompt_version": PROMPT_VERSION},
        "policies": chosen,
    }


def load_testset(conn: psycopg.Connection, corpus: relate.Corpus, model: Model, *, seed: int = 0) -> dict:
    path = EVAL_DIR / "testset.json"
    if path.exists():
        return json.loads(path.read_text())
    testset = build_testset(conn, corpus, model, seed=seed)
    _write_json(path, testset)
    return testset


# ---------------------------------------------------------------- judging


def _clean(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _document_texts(conn: psycopg.Connection, source_ids: list[int]) -> dict[int, dict]:
    with conn.cursor() as cursor:
        cursor.execute(
            """
            SELECT s.id, coalesce(s.summary, ''), r.source_name, s.published_at, r.url, r.content_hash, r.raw_text
            FROM source s JOIN raw_document r ON r.id = s.raw_document_id
            WHERE s.id = ANY(%s)
            """,
            (source_ids,),
        )
        return {
            sid: {"title": _clean(title)[:200], "group": group, "date": str(published or ""), "url": url,
                  "content_hash": content_hash, "text": raw or ""}
            for sid, title, group, published, url, content_hash, raw in cursor.fetchall()
        }


def policy_text(policy: dict, documents: dict[int, dict]) -> str:
    sources = policy["sources"]
    titles = "、".join(dict.fromkeys(s["title"] for s in sources if s["title"]))[:300]
    shown = sources[:3]
    share = EXCERPT // len(shown)
    excerpt = "\n".join(_clean(documents[s["id"]]["text"])[:share] for s in shown)
    return f"名稱：{policy['name']}\n機關：{policy['agency']}\n來源文件：{titles}\n內容摘錄：\n{excerpt}"


def document_text(document: dict) -> str:
    return (f"標題：{document['title']}\n類別：{document['group']}\n日期：{document['date']}\n"
            f"內容摘錄：\n{_clean(document['text'])[:EXCERPT]}")


def judge_prompt(policy: dict, document: dict, documents: dict[int, dict]) -> str:
    return JUDGE_PROMPT.format(policy=policy_text(policy, documents), document=document_text(document))


_GRADE = re.compile(r'"grade"\s*:\s*([0-3])')
_REASON = re.compile(r'"reason"\s*:\s*"([^"]*)"')


def parse_judgment(text: str) -> tuple[int, str] | None:
    grade = _GRADE.search(text)
    if not grade:
        return None
    reason = _REASON.search(text)
    return int(grade.group(1)), reason.group(1) if reason else ""


def judge(prompt: str, client: httpx.Client, *, attempts: int = 3) -> tuple[int, str, str]:
    for _ in range(attempts):
        text, model = gemma.generate_with_model(prompt, client, temperature=0.0)
        parsed = parse_judgment(text)
        if parsed:
            return (*parsed, model)
    raise RuntimeError(f"judge gave no grade after {attempts} attempts: {text[:200]!r}")


# ---------------------------------------------------------------- metrics


def dcg(gains: list[float]) -> float:
    return sum(g / math.log2(i + 2) for i, g in enumerate(gains))


def ndcg_at(ranked: list[int], grades: dict[int, int], k: int = K) -> float:
    ideal = dcg(sorted(grades.values(), reverse=True)[:k])
    return dcg([grades.get(d, 0) for d in ranked[:k]]) / ideal if ideal else 0.0


def metrics(ranked: list[int], grades: dict[int, int], k: int = K) -> dict[str, float | None]:
    top = ranked[:k]
    relevant = {d for d, g in grades.items() if g >= RELEVANT}
    found = sum(d in relevant for d in top)
    return {
        "ndcg@10": ndcg_at(ranked, grades, k),
        "p@10": found / k,
        "recall@10": found / len(relevant) if relevant else None,
        "noise@10": sum(grades.get(d, 0) == 0 for d in top) / k,
        "unjudged@10": sum(d not in grades for d in top),
    }


def bootstrap_ci(values: list[float], *, seed: int = 0) -> tuple[float, float]:
    rng = np.random.default_rng(seed)
    data = np.array(values)
    means = data[rng.integers(0, len(data), (RESAMPLES, len(data)))].mean(axis=1)
    return float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5))


def randomization_p(a: list[float], b: list[float], *, seed: int = 0) -> float:
    """Two-sided paired randomization (sign-flip) test on the mean difference."""

    diff = np.array(a) - np.array(b)
    observed = abs(diff.mean())
    rng = np.random.default_rng(seed)
    signs = rng.choice([-1.0, 1.0], size=(RESAMPLES, len(diff)))
    return float(((np.abs((signs * diff).mean(axis=1)) >= observed - 1e-12).sum() + 1) / (RESAMPLES + 1))


def cohen_kappa(a: list[int], b: list[int], *, weights: str | None = None, levels: int = 4) -> float:
    observed = np.zeros((levels, levels))
    for x, y in zip(a, b):
        observed[x, y] += 1
    observed /= observed.sum()
    expected = np.outer(observed.sum(axis=1), observed.sum(axis=0))
    i, j = np.indices((levels, levels))
    w = ((i - j) ** 2 / (levels - 1) ** 2) if weights == "quadratic" else (i != j).astype(float)
    return float(1 - (w * observed).sum() / (w * expected).sum())


# ---------------------------------------------------------------- the run


def evaluate_links(conn: psycopg.Connection, model: Model, *, run_judge: bool = False, seed: int = 0,
                   client: httpx.Client | None = None, progress: bool = True) -> dict:
    relate.rebuild_bm25_index(conn)  # reproducible BM25 statistics (migration 0018)
    conn.commit()
    corpus = relate.load_corpus(conn, model)
    testset = load_testset(conn, corpus, model, seed=seed)
    policies = testset["policies"]

    runs: dict[str, dict[int, list[tuple[int, float]]]] = {m: {} for m in relate.METHODS}
    for i, policy in enumerate(policies, 1):
        own = {s["id"] for s in policy["sources"]}
        cache: dict = {}
        for method in relate.METHODS:
            runs[method][policy["id"]] = relate.rank(conn, corpus, method, own, cache=cache)[:POOL_DEPTH]
        if progress:
            print(f"  ranked {i}/{len(policies)}", file=sys.stderr, flush=True)
    _write_json(EVAL_DIR / "runs.json", {
        m: {str(p): [[d, round(s, 6)] for d, s in ranked] for p, ranked in by_policy.items()}
        for m, by_policy in runs.items()})

    qrels_path = EVAL_DIR / "qrels.jsonl"
    qrels = {(q["policy_id"], q["source_id"]): q for q in _read_jsonl(qrels_path)}
    pool = sorted({(p["id"], d) for p in policies for m in relate.METHODS for d, _ in runs[m][p["id"]]})
    missing = [pair for pair in pool if pair not in qrels]
    if missing and run_judge:
        by_id = {p["id"]: p for p in policies}
        own_ids = [s["id"] for p in policies for s in p["sources"]]
        documents = _document_texts(conn, sorted({d for _, d in missing} | set(own_ids)))
        if conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE and run_judge:
            conn.rollback()  # read-only so far: release locks before an hour of LLM calls
        client = client or httpx.Client(timeout=gemma.REQUEST_TIMEOUT)

        def judged(pair: tuple[int, int]) -> dict:
            pid, sid = pair
            grade, reason, judge_model = judge(judge_prompt(by_id[pid], documents[sid], documents), client)
            return {"policy_id": pid, "source_id": sid, "source_url": documents[sid]["url"],
                    "content_hash": documents[sid]["content_hash"], "grade": grade, "reason": reason,
                    "judge": judge_model, "prompt_version": PROMPT_VERSION}

        # Pairs are independent; parallel calls overlap the overload retries (the per-model token and
        # request budget in gemma.py still paces them). Each judgment is appended as it lands.
        with ThreadPoolExecutor(max_workers=JUDGE_WORKERS) as pool_:
            futures = [pool_.submit(judged, pair) for pair in missing]
            failed = 0
            for n, future in enumerate(as_completed(futures), 1):
                try:
                    record = future.result()
                except RuntimeError as error:  # Gemma overloaded past every retry: leave it for the next run
                    failed += 1
                    print(f"  judge failed ({failed}): {error}", file=sys.stderr, flush=True)
                    continue
                _append_jsonl(qrels_path, record)
                qrels[(record["policy_id"], record["source_id"])] = record
                if progress:
                    print(f"  judged {n}/{len(missing)}", file=sys.stderr, flush=True)

    grades: dict[int, dict[int, int]] = {}
    for (pid, sid), q in qrels.items():
        grades.setdefault(pid, {})[sid] = q["grade"]

    per_method: dict[str, dict[str, list]] = {}
    for method in relate.METHODS:
        rows = [(p, metrics([d for d, _ in runs[method][p["id"]]], grades.get(p["id"], {}))) for p in policies]
        per_method[method] = {"policies": [p["id"] for p, _ in rows], "groups": [p["group"] for p, _ in rows],
                              **{key: [m[key] for _, m in rows] for key in rows[0][1]}}

    def mean(values: list) -> float | None:
        values = [v for v in values if v is not None]
        return float(np.mean(values)) if values else None

    best = max(relate.METHODS, key=lambda m: mean(per_method[m]["ndcg@10"]))
    summary = {}
    for method in relate.METHODS:
        data = per_method[method]
        low, high = bootstrap_ci(data["ndcg@10"], seed=seed)
        summary[method] = {
            "ndcg@10": mean(data["ndcg@10"]), "ndcg@10_ci95": [low, high],
            "p@10": mean(data["p@10"]), "recall@10": mean(data["recall@10"]), "noise@10": mean(data["noise@10"]),
            "unjudged@10": int(sum(data["unjudged@10"])),
            "p_vs_best": None if method == best else randomization_p(per_method[best]["ndcg@10"], data["ndcg@10"], seed=seed),
            "ndcg@10_by_group": {g: mean([v for v, gg in zip(data["ndcg@10"], data["groups"]) if gg == g])
                                 for g in STRATA},
        }

    pool_set = set(pool)
    grade_counts = {g: sum(1 for pair, q in qrels.items() if pair in pool_set and q["grade"] == g) for g in range(4)}
    report = {
        "model": model.key,
        "corpus_fingerprint": corpus.fingerprint,
        "corpus_matches_testset": corpus.fingerprint == testset["corpus"]["fingerprint"],
        "policies": len(policies),
        "pool": {"pairs": len(pool), "judged": sum(pair in qrels for pair in pool),
                 "grades": grade_counts},
        "best": best,
        "methods": summary,
        "audit": audit_agreement(qrels),
    }
    write_audit_sample(conn, testset, qrels, seed=seed)
    _write_json(EVAL_DIR / "results.json", report)
    (EVAL_DIR / "results.md").write_text(results_markdown(report))
    return report


# ---------------------------------------------------------------- second-judge audit


def write_audit_sample(conn: psycopg.Connection, testset: dict, qrels: dict, *, seed: int = 0) -> None:
    """A seeded sample of judged pairs, ``AUDIT_PER_GRADE`` per first-judge grade, written WITHOUT grades."""

    path = EVAL_DIR / "audit_sample.jsonl"
    if path.exists() or not qrels:
        return
    rng = random.Random(seed)
    picked: list[tuple[int, int]] = []
    for g in range(4):
        pairs = sorted(pair for pair, q in qrels.items() if q["grade"] == g)
        picked += rng.sample(pairs, min(AUDIT_PER_GRADE, len(pairs)))
    rng.shuffle(picked)
    by_id = {p["id"]: p for p in testset["policies"]}
    documents = _document_texts(conn, sorted({s for _, s in picked} | {s["id"] for p in testset["policies"]
                                                                       for s in p["sources"]}))
    for pid, sid in picked:
        _append_jsonl(path, {"policy_id": pid, "source_id": sid,
                             "policy": policy_text(by_id[pid], documents), "document": document_text(documents[sid])})


def audit_agreement(qrels: dict) -> dict | None:
    second = _read_jsonl(EVAL_DIR / "audit_second_judge.jsonl")
    pairs = [(qrels[(r["policy_id"], r["source_id"])]["grade"], r["grade"]) for r in second
             if (r["policy_id"], r["source_id"]) in qrels]
    if not pairs:
        return None
    first, other = [a for a, _ in pairs], [b for _, b in pairs]
    binary = ([int(a >= RELEVANT) for a in first], [int(b >= RELEVANT) for b in other])
    return {
        "pairs": len(pairs),
        "second_judge": second[0].get("judge"),
        "exact_agreement": sum(a == b for a, b in pairs) / len(pairs),
        "within_one": sum(abs(a - b) <= 1 for a, b in pairs) / len(pairs),
        "quadratic_kappa": cohen_kappa(first, other, weights="quadratic"),
        "binary_agreement": sum(a == b for a, b in zip(*binary)) / len(pairs),
        "binary_kappa": cohen_kappa(*binary, levels=2),
    }


# ---------------------------------------------------------------- report


def results_markdown(report: dict) -> str:
    def f(v: float | None) -> str:
        return "–" if v is None else f"{v:.3f}"

    lines = [
        "# Link scoring evaluation — results",
        "",
        f"Generated by `pipeline eval links` (model `{report['model']}`, corpus `{report['corpus_fingerprint']}`, "
        f"{report['policies']} policies). Procedure: [`README.md`](README.md).",
        "",
        f"Pool: {report['pool']['pairs']} pairs, {report['pool']['judged']} judged; grades "
        + ", ".join(f"{g}: {n}" for g, n in report["pool"]["grades"].items()) + ".",
        "",
        "| Method | nDCG@10 (95% CI) | P@10 | Recall@10 (pool) | Noise@10 | p vs best | nDCG@10 行政院 | nDCG@10 新竹市 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    ordered = sorted(report["methods"].items(), key=lambda item: -(item[1]["ndcg@10"] or 0))
    for method, m in ordered:
        low, high = m["ndcg@10_ci95"]
        groups = list(m["ndcg@10_by_group"].values())
        p = "best" if m["p_vs_best"] is None else f"{m['p_vs_best']:.3f}"
        lines.append(f"| `{method}` | {f(m['ndcg@10'])} ({low:.3f}–{high:.3f}) | {f(m['p@10'])} | "
                     f"{f(m['recall@10'])} | {f(m['noise@10'])} | {p} | {f(groups[0])} | {f(groups[1])} |")
    audit = report.get("audit")
    lines += ["", "## Judge agreement", ""]
    if audit:
        lines.append(
            f"{audit['pairs']} pairs re-graded blind by {audit['second_judge']}: exact {audit['exact_agreement']:.2f}, "
            f"within one grade {audit['within_one']:.2f}, quadratic-weighted κ {audit['quadratic_kappa']:.2f}; "
            f"relevant/not (grade ≥ {RELEVANT}) agreement {audit['binary_agreement']:.2f}, κ {audit['binary_kappa']:.2f}.")
    else:
        lines.append("Not yet measured (no `audit_second_judge.jsonl`).")
    return "\n".join(lines) + "\n"
