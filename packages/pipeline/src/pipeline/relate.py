"""Policy-as-query link scoring (Stage 5): candidate methods for rolling chunk matches up to documents.

A policy is queried by the chunks of its own sources. Candidates are every other chunked source.
Each method turns chunk similarities into one score per candidate document; ``pipeline eval links``
measures them against a judged test set (see link-data-plan.md, "Link scoring — candidate methods").

Vector methods use **exact** cosine similarity in NumPy over the whole corpus (~31k chunks × 1024),
so scores are deterministic: no approximate-index noise in the evaluation.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass

import numpy as np
import psycopg

from pipeline.embedders import Model

NEAR_COPY = 0.95  # cosine at which two chunks count as copies of each other (same as the chunk eval)
BM25_DEPTH = 1000  # BM25 candidate chunks fetched per query chunk
RRF_K = 60  # Cormack et al. 2009
METHODS = ("maxp", "meanpool", "maxsim", "maxsim_idf", "bm25", "hybrid")


@dataclass
class Corpus:
    """Every embedded source chunk, grouped by document (owner), in a fixed order."""

    chunk_ids: np.ndarray  # (n,) int64
    texts: list[str]
    vectors: np.ndarray  # (n, d) float32, unit length
    doc_ids: np.ndarray  # (D,) int64, source ids in ascending order
    doc_starts: np.ndarray  # (D,) start row of each document's chunks
    chunk_doc: np.ndarray  # (n,) document index of each chunk
    _idf: np.ndarray | None = None

    @property
    def fingerprint(self) -> str:
        """Hash of chunk ids, texts and vectors: identifies the exact corpus an eval ran on."""

        digest = hashlib.sha256()
        digest.update(self.chunk_ids.tobytes())
        for text in self.texts:
            digest.update(text.encode())
        digest.update(np.round(self.vectors, 5).tobytes())
        return digest.hexdigest()[:16]

    def rows_of(self, source_ids: set[int]) -> np.ndarray:
        """Chunk rows belonging to these documents."""

        mask = np.isin(self.doc_ids, list(source_ids))
        return np.flatnonzero(mask[self.chunk_doc])

    def idf(self) -> np.ndarray:
        if self._idf is None:
            self._idf = chunk_idf(self)
        return self._idf


def load_corpus(conn: psycopg.Connection, model: Model) -> Corpus:
    with conn.cursor() as cursor:
        cursor.execute(
            f"""
            SELECT c.id, c.owner_id, c.text, c.{model.column}::text
            FROM chunk c
            WHERE c.owner_type = 'source' AND c.{model.column} IS NOT NULL
            ORDER BY c.owner_id, c.seq, c.id
            """
        )
        rows = cursor.fetchall()
    if not rows:
        raise SystemExit(f"no source chunks have {model.key} embeddings; run `pipeline embed --model {model.key}`")
    chunk_ids = np.array([r[0] for r in rows], dtype=np.int64)
    owners = np.array([r[1] for r in rows], dtype=np.int64)
    vectors = np.stack([np.fromstring(r[3][1:-1], dtype=np.float32, sep=",") for r in rows])
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    doc_ids, doc_starts, chunk_doc = np.unique(owners, return_index=True, return_inverse=True)
    return Corpus(chunk_ids, [r[2] for r in rows], vectors, doc_ids, doc_starts, chunk_doc)


def chunk_idf(corpus: Corpus, *, threshold: float = NEAR_COPY, block: int = 1024) -> np.ndarray:
    """IDF of each chunk over near-copies: log((N+1)/df) / log(N+1), df = documents holding a copy.

    A chunk found (cosine ≥ ``threshold``) in many documents — a form legend, a KPI table header —
    carries little about any one of them, so it weighs little. A unique chunk weighs ~1. Counted,
    not judged: nothing is labelled "template" and nothing is removed.
    """

    n_docs = len(corpus.doc_ids)
    df = np.empty(len(corpus.chunk_ids), dtype=np.int64)
    for start in range(0, len(df), block):
        sims = corpus.vectors[start:start + block] @ corpus.vectors.T
        rows, cols = np.nonzero(sims >= threshold)
        docs = corpus.chunk_doc[cols]
        # distinct (row, doc) pairs → documents per row
        pairs = np.unique(rows.astype(np.int64) * n_docs + docs)
        counts = np.bincount(pairs // n_docs, minlength=min(block, len(df) - start))
        df[start:start + block] = np.maximum(counts, 1)
    return (np.log((n_docs + 1) / df) / math.log(n_docs + 1)).astype(np.float32)


def _doc_max(corpus: Corpus, sims: np.ndarray) -> np.ndarray:
    """Per query row, the best similarity inside each document: (q, n) → (q, D)."""

    return np.maximum.reduceat(sims, corpus.doc_starts, axis=-1)


def _ranked(corpus: Corpus, scores: np.ndarray, exclude: set[int]) -> list[tuple[int, float]]:
    order = sorted(
        (i for i in range(len(corpus.doc_ids)) if int(corpus.doc_ids[i]) not in exclude),
        key=lambda i: (-float(scores[i]), int(corpus.doc_ids[i])),
    )
    return [(int(corpus.doc_ids[i]), float(scores[i])) for i in order]


def score_vector(corpus: Corpus, method: str, query_rows: np.ndarray) -> np.ndarray:
    """Document scores (D,) for one of the vector methods."""

    vectors = corpus.vectors[query_rows]
    if method == "meanpool":
        pooled = vectors.mean(axis=0)
        pooled /= np.linalg.norm(pooled)
        return _doc_max(corpus, corpus.vectors @ pooled)
    best = _doc_max(corpus, vectors @ corpus.vectors.T)  # (q, D)
    if method == "maxp":
        return best.max(axis=0)
    if method == "maxsim":
        return best.mean(axis=0)
    if method == "maxsim_idf":
        weights = corpus.idf()[query_rows]
        return (weights[:, None] * best).sum(axis=0) / weights.sum()
    raise ValueError(f"not a vector method: {method}")


def score_bm25(conn: psycopg.Connection, corpus: Corpus, query_rows: np.ndarray,
               exclude: set[int], *, depth: int = BM25_DEPTH) -> np.ndarray:
    """Σ over query chunks of BM25(best chunk of D) / BM25(best chunk overall); 0 where D is not retrieved."""

    position = {int(d): i for i, d in enumerate(corpus.doc_ids)}
    scores = np.zeros(len(corpus.doc_ids), dtype=np.float64)
    with conn.cursor() as cursor:
        for row in query_rows:
            cursor.execute(
                """
                SELECT c.owner_id, max(s.score) FROM (
                    SELECT id, pdb.score(id) AS score FROM chunk
                    WHERE text ||| %s AND owner_type = 'source' AND NOT (owner_id = ANY(%s))
                    ORDER BY pdb.score(id) DESC, id LIMIT %s
                ) s JOIN chunk c ON c.id = s.id
                GROUP BY c.owner_id
                """,
                (corpus.texts[row], list(exclude), depth),
            )
            hits = [(position[o], float(s)) for o, s in cursor.fetchall() if o in position]
            if not hits:
                continue
            top = max(s for _, s in hits)
            for i, s in hits:
                scores[i] += s / top
    return scores


def rrf(*rankings: list[tuple[int, float]], k: int = RRF_K) -> list[tuple[int, float]]:
    fused: dict[int, float] = {}
    for ranking in rankings:
        for rank, (doc, _) in enumerate(ranking, 1):
            fused[doc] = fused.get(doc, 0.0) + 1.0 / (k + rank)
    return sorted(fused.items(), key=lambda item: (-item[1], item[0]))


def rank(conn: psycopg.Connection, corpus: Corpus, method: str, own_sources: set[int],
         *, cache: dict | None = None) -> list[tuple[int, float]]:
    """All candidate documents for a policy (its own sources excluded), best first: (source_id, score).

    ``cache`` (optional) memoizes rankings across calls, so ``hybrid`` reuses ``bm25`` / ``maxsim_idf``.
    """

    key = (method, frozenset(own_sources))
    if cache is not None and key in cache:
        return cache[key]
    query_rows = corpus.rows_of(own_sources)
    if len(query_rows) == 0:
        ranked: list[tuple[int, float]] = []
    elif method == "bm25":
        ranked = _ranked(corpus, score_bm25(conn, corpus, query_rows, own_sources), own_sources)
    elif method == "hybrid":
        keyword = [(d, s) for d, s in rank(conn, corpus, "bm25", own_sources, cache=cache) if s > 0]  # retrieved only
        ranked = rrf(rank(conn, corpus, "maxsim_idf", own_sources, cache=cache), keyword)
    else:
        ranked = _ranked(corpus, score_vector(corpus, method, query_rows), own_sources)
    if cache is not None:
        cache[key] = ranked
    return ranked
