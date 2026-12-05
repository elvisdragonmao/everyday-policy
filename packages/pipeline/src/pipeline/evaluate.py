"""Semantic chunk-quality eval — "does each chunk represent one specific part of its document?"

Run on a deterministic sample of embedded chunks, per model (``pipeline eval chunks --model``):

- **specific → self-retrieval.** Gemma writes one question each sampled chunk answers (cached, so every
  model is scored on the *same* questions). The question is embedded and searched against the whole
  corpus; a hit is the chunk itself (or an identical-text copy) in the top-k. Reports recall@1,
  recall@k and MRR@k, plus **document recall@1** (the top hit is from the right document — what
  linking needs, since chunk hits roll up to their owner). A blurry chunk loses to many others; a
  noisy one is never found.
- **not blurred → cohesion.** The chunk's sentences are embedded; cohesion is their mean pairwise
  cosine. Absolute cosines differ by model, so it is reported against a **baseline** (sentence pairs
  from *different* chunks) — the **lift** is what to compare.
- **not noisy → near-duplicates.** How many other chunks sit at ≥ ``NEAR_DUP`` cosine to each sampled
  chunk (boilerplate repeated across documents), plus the model-free exact-duplicate rate.

A report, not yet a gate: thresholds get set once baselines exist (see link-data-plan.md).
"""

from __future__ import annotations

import hashlib
import itertools
import json
import random
import re
import statistics
import sys
from pathlib import Path

import httpx
import psycopg

from pipeline import gemma
from pipeline.embedders import Model, embedder
from pipeline.search import neighbors, vector_of

NEAR_DUP = 0.95
MIN_SENTENCE = 8  # characters; shorter fragments carry too little meaning to embed alone
MAX_SENTENCES = 6  # per chunk, bounds the embedding calls (matters on rate-limited hosted models)
QUESTION_CACHE = Path(__file__).resolve().parents[2] / ".cache" / "eval_questions.json"

QUESTION_PROMPT = """你是評估檢索系統的出題者。以下是一段政府文件的段落。
請寫出「一個」具體的繁體中文問題，必須只有這段落能回答，且讀者看到問題就知道在問哪件事。
不要逐字抄寫段落裡的長句，改用自己的話；不要問「本段落」之類指涉文字本身的問題。
只輸出問題本身，一行。

段落：
{text}"""


def _cos(a: list[float], b: list[float]) -> float:
    return sum(x * y for x, y in zip(a, b))  # all models return unit vectors


def _sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[。！？；])|\n+", text)
    cleaned = [re.sub(r"^[\s\-*#|>\d.、()（）]+", "", p).strip() for p in parts]
    return [s for s in cleaned if len(s) >= MIN_SENTENCE][:MAX_SENTENCES]


def sample_chunks(
    conn: psycopg.Connection, models: list[Model], n: int, seed: int
) -> list[tuple[int, str, int, str]]:
    """A deterministic sample of prose chunks embedded by all ``models``: (id, owner_type, owner_id, text)."""

    embedded = " AND ".join(f"{m.column} IS NOT NULL" for m in models)
    with conn.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT id, owner_type, owner_id, text FROM chunk
            WHERE {embedded} AND length(text) >= 80
            ORDER BY md5(id::text || %s) LIMIT %s
            """,
            (str(seed), n),
        )
        return cursor.fetchall()


def _questions(texts: list[str], client: httpx.Client) -> list[str]:
    cache = json.loads(QUESTION_CACHE.read_text()) if QUESTION_CACHE.exists() else {}
    out = []
    for i, text in enumerate(texts, 1):
        key = hashlib.sha256(text.encode()).hexdigest()
        if key not in cache:
            print(f"  gemma question {i}/{len(texts)}", file=sys.stderr, flush=True)
            cache[key] = gemma.generate(QUESTION_PROMPT.format(text=text), client).splitlines()[0].strip()
            QUESTION_CACHE.parent.mkdir(parents=True, exist_ok=True)
            QUESTION_CACHE.write_text(json.dumps(cache, ensure_ascii=False, indent=1))
        out.append(cache[key])
    return out


def _embed_all(embed, texts: list[str], batch: int) -> list[list[float]]:
    vectors: list[list[float]] = []
    for start in range(0, len(texts), batch):
        vectors += embed(texts[start : start + batch])
    return vectors


def evaluate(
    conn: psycopg.Connection,
    model: Model,
    *,
    sample: int = 50,
    k: int = 10,
    seed: int = 0,
    questions: bool = True,
    within: list[Model] | None = None,
    client: httpx.Client | None = None,
) -> dict[str, object]:
    """``within``: also require these models' vectors (sample *and* search pool) — a fair comparison."""

    owns_client = client is None
    client = client or httpx.Client(timeout=300.0)
    try:
        return _evaluate(conn, model, sample=sample, k=k, seed=seed, questions=questions,
                         within=within or [], client=client)
    finally:
        if owns_client:
            client.close()


def _evaluate(conn, model, *, sample, k, seed, questions, within, client) -> dict[str, object]:
    rows = sample_chunks(conn, [model, *within], sample, seed)
    if not rows:
        raise SystemExit(f"no chunks embedded with {model.key} yet — run `pipeline embed --model {model.key}`")
    embed = embedder(model, client)
    with conn.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM chunk WHERE " + " AND ".join(
            f"{m.column} IS NOT NULL" for m in [model, *within]))
        pool = cursor.fetchone()[0]
    report: dict[str, object] = {"model": model.key, "pool": pool, "sample": len(rows), "k": k}

    # --- specific: self-retrieval with Gemma-written questions ---
    if questions:
        asked = _questions([text for *_, text in rows], client)
        qvecs = _embed_all(embed, asked, model.batch_size)
        ranks, doc_ranks, misses = [], [], []
        for (chunk_id, owner_type, owner_id, text), question, qvec in zip(rows, asked, qvecs):
            hits = neighbors(conn, model, qvec, k=k, within=within)
            rank = next((i for i, h in enumerate(hits, 1) if h.chunk_id == chunk_id or h.text == text), None)
            ranks.append(rank)
            # linking rolls chunk hits up to their document, so a sibling chunk winning is still a hit
            doc_ranks.append(next((i for i, h in enumerate(hits, 1)
                                   if (h.owner_type, h.owner_id) == (owner_type, owner_id)), None))
            if rank != 1:
                misses.append({"chunk": chunk_id, "rank": rank, "question": question,
                               "target": " ".join(text.split())[:80],
                               "got": " ".join(hits[0].text.split())[:80] if hits else None,
                               "got_chunk": hits[0].chunk_id if hits else None,
                               "same_document": bool(hits) and (hits[0].owner_type, hits[0].owner_id) == (owner_type, owner_id)})
        n = len(ranks)
        report["self_retrieval"] = {
            "recall@1": round(sum(r == 1 for r in ranks) / n, 3),
            f"recall@{k}": round(sum(r is not None for r in ranks) / n, 3),
            f"mrr@{k}": round(sum(1 / r for r in ranks if r) / n, 3),
            "document_recall@1": round(sum(r == 1 for r in doc_ranks) / n, 3),
            "misses": misses[:8],
        }

    # --- not blurred: sentence cohesion vs. a cross-chunk baseline ---
    per_chunk = [(chunk_id, _sentences(text), text) for chunk_id, _, _, text in rows]
    per_chunk = [item for item in per_chunk if len(item[1]) >= 2]
    flat = [s for _, sents, _ in per_chunk for s in sents]
    svecs = iter(_embed_all(embed, flat, model.batch_size))
    grouped = [(chunk_id, [next(svecs) for _ in sents], text) for chunk_id, sents, text in per_chunk]
    cohesion = {chunk_id: statistics.fmean(_cos(a, b) for a, b in itertools.combinations(vecs, 2))
                for chunk_id, vecs, _ in grouped}
    rng = random.Random(seed)
    cross = [_cos(rng.choice(a[1]), rng.choice(b[1]))
             for a, b in (rng.sample(grouped, 2) for _ in range(500))] if len(grouped) >= 2 else []
    if cohesion:
        median = statistics.median(cohesion.values())
        baseline = statistics.fmean(cross) if cross else 0.0
        texts = {chunk_id: text for chunk_id, _, text in grouped}
        report["cohesion"] = {
            "chunks": len(cohesion),
            "median": round(median, 3),
            "cross_chunk_baseline": round(baseline, 3),
            "lift": round(median - baseline, 3),
            "least_cohesive": [{"chunk": cid, "cohesion": round(c, 3), "text": " ".join(texts[cid].split())[:80]}
                               for cid, c in sorted(cohesion.items(), key=lambda kv: kv[1])[:5]],
        }

    # --- not noisy: near-duplicates of each sampled chunk + exact duplicates corpus-wide ---
    dup_counts = []
    for chunk_id, owner_type, owner_id, _ in rows:
        vector = vector_of(conn, model, chunk_id)
        hits = neighbors(conn, model, vector, k=20, within=within)
        dup_counts.append(sum(1 for h in hits if h.chunk_id != chunk_id and h.similarity >= NEAR_DUP))
    with conn.cursor() as cursor:
        cursor.execute(
            "SELECT coalesce(sum(n), 0)::bigint, (SELECT count(*) FROM chunk) FROM "
            "(SELECT count(*) AS n FROM chunk GROUP BY md5(text) HAVING count(*) > 1) d"
        )
        dup_rows, total = cursor.fetchone()
    report["duplicates"] = {
        f"sample_with_near_dup(>={NEAR_DUP})": round(sum(c > 0 for c in dup_counts) / len(dup_counts), 3),
        "mean_near_dups": round(statistics.fmean(dup_counts), 2),
        "corpus_exact_dup_rate": round(dup_rows / total, 3) if total else 0.0,
    }
    return report
