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


_BM25_QUERY = """
    SELECT c.owner_id, max(s.score) FROM (
        SELECT id, pdb.score(id) AS score FROM chunk
        WHERE text ||| %s AND owner_type = 'source' AND NOT (owner_id = ANY(%s))
        ORDER BY pdb.score(id) DESC, id LIMIT %s
    ) s JOIN chunk c ON c.id = s.id
    GROUP BY c.owner_id
"""


def bm25_segments(conn: psycopg.Connection) -> int:
    with conn.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM paradedb.index_info('chunk_search')")
        return int(cursor.fetchone()[0])


def rebuild_bm25_index(conn: psycopg.Connection) -> None:
    """Rebuild the BM25 index from the table's live rows, into one segment (migration 0013).

    pg_search's BM25 statistics are per segment, and rows inserted by a transaction that rolled
    back stay in them until a rebuild; neither shows in the segment count, since merges fold
    them into one. So relate and the evals always rebuild before scoring (well under a second
    for 30k chunks). It runs in the caller's transaction: commit to keep it.
    """

    with conn.cursor() as cursor:
        cursor.execute("REINDEX INDEX chunk_search")


def bm25_documents(conn: psycopg.Connection, texts: list[str], exclude: set[int], *,
                   depth: int = BM25_DEPTH, keep: set[int] | None = None) -> dict[int, float]:
    """The `bm25` method: Σ over query chunks of BM25(best chunk of D) / BM25(best chunk overall).

    Only documents some query chunk retrieves (in its top ``depth`` chunks) get a score. ``keep``,
    if given, restricts the documents considered (the eval's corpus), before normalising.
    """

    scores: dict[int, float] = {}
    excluded = sorted(exclude)
    with conn.cursor() as cursor:
        for text in texts:
            cursor.execute(_BM25_QUERY, (text, excluded, depth))
            hits = [(int(o), float(s)) for o, s in cursor.fetchall() if keep is None or o in keep]
            if not hits:
                continue
            top = max(s for _, s in hits)
            for doc, s in hits:
                scores[doc] = scores.get(doc, 0.0) + s / top
    return scores


def score_bm25(conn: psycopg.Connection, corpus: Corpus, query_rows: np.ndarray,
               exclude: set[int], *, depth: int = BM25_DEPTH) -> np.ndarray:
    """``bm25_documents`` over the corpus, as a (D,) array; 0 where D is not retrieved."""

    position = {int(d): i for i, d in enumerate(corpus.doc_ids)}
    found = bm25_documents(conn, [corpus.texts[row] for row in query_rows], exclude, depth=depth,
                           keep=set(position))
    scores = np.zeros(len(corpus.doc_ids), dtype=np.float64)
    for doc, score in found.items():
        scores[position[doc]] = score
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


# ---------------------------------------------------------------- building the links (`pipeline relate`)

TOP_SOURCES = 10  # related documents kept per policy (plan: a parameter, tuned later)
TOP_POLICIES = 5  # related policies kept per policy
DERIVED = ("similarity", "llm")  # policy_source rows that are found links, not a policy's own documents


@dataclass
class Links:
    sources: list[tuple[int, float]]  # (source_id, score), best first
    policies: list[tuple[int, float]]  # (policy_id, score), best first
    queries: int  # query chunks used


def load_policies(conn: psycopg.Connection) -> tuple[dict[int, set[int]], dict[int, list[str]]]:
    """Each policy's own sources, and each chunked source's chunk texts in reading order.

    A policy's own sources are its **official** sources linked by anything but this stage
    (``DERIVED``): the query is the government's own text, never a social post the crawler
    linked to the policy by keyword (``is_official = false``).
    """

    with conn.cursor() as cursor:
        cursor.execute(
            """
            SELECT p.id, coalesce(array_agg(ps.source_id ORDER BY ps.source_id)
                                  FILTER (WHERE ps.source_id IS NOT NULL), '{}')
            FROM policy p
            LEFT JOIN (policy_source ps JOIN source s ON s.id = ps.source_id AND s.is_official)
                ON ps.policy_id = p.id AND ps.found_by <> ALL(%s::found_by[])
            GROUP BY p.id ORDER BY p.id
            """,
            (list(DERIVED),),
        )
        own = {pid: set(sources) for pid, sources in cursor.fetchall()}
        cursor.execute("SELECT owner_id, text FROM chunk WHERE owner_type = 'source' ORDER BY owner_id, seq, id")
        texts: dict[int, list[str]] = {}
        for source_id, text in cursor.fetchall():
            texts.setdefault(source_id, []).append(text)
    return own, texts


def unofficial_sources(conn: psycopg.Connection) -> set[int]:
    """Sources that are not official text (Threads posts and comments): never a related document."""

    with conn.cursor() as cursor:
        cursor.execute("SELECT id FROM source WHERE NOT is_official")
        return {sid for (sid,) in cursor.fetchall()}


def _top(scores: dict[int, float], n: int) -> list[tuple[int, float]]:
    return sorted(scores.items(), key=lambda item: (-item[1], item[0]))[:n]


def relate_policy(conn: psycopg.Connection, policy_id: int, own: dict[int, set[int]],
                  texts: dict[int, list[str]], *, top_sources: int = TOP_SOURCES,
                  top_policies: int = TOP_POLICIES, depth: int = BM25_DEPTH,
                  unofficial: frozenset[int] | set[int] = frozenset()) -> Links:
    """One policy's related documents and policies by the `bm25` method (link-data-plan.md, "Result").

    The query is every chunk of the policy's own sources; those sources, and ``unofficial`` ones
    (social posts), are never candidates. The stored score is the method's sum divided by the
    number of query chunks, so it lies in [0, 1]; it ranks within a policy, and is not a calibrated
    cross-policy threshold (link-data-plan.md, "Tuning measurements"); the ranking is the method's. Another policy scores the best
    score among its own sources (documents the two policies share are excluded, so never count).
    """

    mine = own.get(policy_id, set())
    queries = [text for source in sorted(mine) for text in texts.get(source, [])]
    if not queries:
        return Links([], [], 0)
    found = {doc: score / len(queries)
             for doc, score in bm25_documents(conn, queries, mine | unofficial, depth=depth).items()}
    related: dict[int, float] = {}
    for other, sources in own.items():
        if other == policy_id:
            continue
        best = max((found[s] for s in sources if s in found), default=0.0)
        if best > 0:
            related[other] = best
    return Links(_top(found, top_sources), _top(related, top_policies), len(queries))


def _replace(cursor: psycopg.Cursor, table: str, column: str, policy_id: int,
             wanted: list[tuple[int, float]], *, owner: str = "policy_id",
             found_by: str = "similarity") -> dict[str, int]:
    """Make this owner's ``found_by`` rows in ``table`` equal ``wanted``; other found_by untouched.

    ``owner`` names the column holding ``policy_id``: ``policy_id``, or ``source_id`` for source_source.
    """

    cursor.execute(f"SELECT {column}, score FROM {table} WHERE {owner} = %s AND found_by = %s",
                   (policy_id, found_by))
    current = dict(cursor.fetchall())
    target = dict(wanted)
    stale = sorted(set(current) - set(target))
    if stale:
        cursor.execute(f"DELETE FROM {table} WHERE {owner} = %s AND found_by = %s AND {column} = ANY(%s)",
                       (policy_id, found_by, stale))
    updated = 0
    for other in sorted(set(current) & set(target)):
        if not math.isclose(current[other], target[other], rel_tol=1e-6, abs_tol=1e-7):
            cursor.execute(f"UPDATE {table} SET score = %s WHERE {owner} = %s AND {column} = %s "
                           "AND found_by = %s", (target[other], policy_id, other, found_by))
            updated += 1
    added = 0
    for other in sorted(set(target) - set(current)):
        cursor.execute(f"INSERT INTO {table} ({owner}, {column}, found_by, score) "
                       "VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING", (policy_id, other, found_by, target[other]))
        added += cursor.rowcount
    return {"added": added, "updated": updated, "removed": len(stale)}


def relate(conn: psycopg.Connection, *, policy_ids: list[int] | None = None, top_sources: int = TOP_SOURCES,
           top_policies: int = TOP_POLICIES, depth: int = BM25_DEPTH, progress: bool = True,
           commit: bool = True) -> dict:
    """Refresh the similarity links (policy_source, policy_policy) of every policy, or of ``policy_ids``.

    Commits after each policy (unless ``commit`` is false, as in tests), so an interrupted run keeps
    what it finished; a re-run recomputes
    and converges (a refresh: links that no longer rank are removed). ``manual``, ``keyword`` and
    ``llm`` rows are never touched, and a pair they already hold is not duplicated.
    """

    import sys
    import time

    rebuild_bm25_index(conn)
    if commit:
        conn.commit()
    own, texts = load_policies(conn)
    unofficial = unofficial_sources(conn)
    todo = sorted(own) if policy_ids is None else sorted(set(policy_ids) & set(own))
    totals = {table: {"added": 0, "updated": 0, "removed": 0} for table in ("policy_source", "policy_policy")}
    skipped = queries = 0
    started = time.monotonic()
    for done, policy_id in enumerate(todo, 1):
        links = relate_policy(conn, policy_id, own, texts, top_sources=top_sources,
                              top_policies=top_policies, depth=depth, unofficial=unofficial)
        skipped += links.queries == 0
        queries += links.queries
        with conn.cursor() as cursor:
            for table, column, wanted in (("policy_source", "source_id", links.sources),
                                          ("policy_policy", "related_policy_id", links.policies)):
                for key, value in _replace(cursor, table, column, policy_id, wanted).items():
                    totals[table][key] += value
        if commit:
            conn.commit()
        if progress:
            elapsed = time.monotonic() - started
            print(f"relate: {done}/{len(todo)} policy {policy_id} ({links.queries} query chunks) "
                  f"{elapsed:.0f}s elapsed", file=sys.stderr, flush=True)
    return {"method": "bm25", "policies": len(todo), "without_chunks": skipped, "query_chunks": queries,
            "top_sources": top_sources, "top_policies": top_policies, "depth": depth,
            "seconds": round(time.monotonic() - started, 1), **totals}


# ---------------------------------------------------------------- per-chapter links (`pipeline relate --chapters`)

NATIONAL_PLANS = "國家施政計畫"  # raw_document.source_name of the national plans' ministry chapters
DEADLOCK_RETRIES = 5  # attempts per chapter when Postgres cancels it to break a deadlock


def load_chapters(conn: psycopg.Connection, own: dict[int, set[int]]) -> dict[int, set[int]]:
    """Each 國家施政計畫 chapter (a source id) and the documents its links skip.

    A chapter is an official source that a national plan holds as its own (``own``, from
    ``load_policies``). It skips every source of its plan, as ``pipeline eval chapters`` measured:
    its sibling chapters are already on the plan's page. (No chapter belongs to two plans today; one
    that did would skip both plans' sources.)
    """

    with conn.cursor() as cursor:
        cursor.execute(
            """
            SELECT ps.policy_id, s.id FROM policy_source ps
            JOIN source s ON s.id = ps.source_id AND s.is_official
            JOIN raw_document r ON r.id = s.raw_document_id
            WHERE r.source_name = %s AND ps.found_by <> ALL(%s::found_by[])
            ORDER BY s.id, ps.policy_id
            """,
            (NATIONAL_PLANS, list(DERIVED)),
        )
        chapters: dict[int, set[int]] = {}
        for policy_id, source_id in cursor.fetchall():
            chapters.setdefault(source_id, {source_id}).update(own.get(policy_id, set()))
    return chapters


def relate_chapter(conn: psycopg.Connection, chapter_id: int, skip: set[int], texts: dict[int, list[str]], *,
                   top_sources: int = TOP_SOURCES, depth: int = BM25_DEPTH,
                   unofficial: frozenset[int] | set[int] = frozenset()) -> tuple[list[tuple[int, float]], int]:
    """One chapter's related documents by the `bm25` method, queried by the chapter's own chunks.

    The method and the score are ``relate_policy``'s (the sum over query chunks divided by their
    number, in [0, 1]). ``skip`` (its plan's sources) and ``unofficial`` sources are never
    candidates. Returns (top documents best first, query chunks used).
    """

    queries = texts.get(chapter_id, [])
    if not queries:
        return [], 0
    found = bm25_documents(conn, queries, skip | unofficial, depth=depth)
    return _top({doc: score / len(queries) for doc, score in found.items()}, top_sources), len(queries)


def relate_chapters(conn: psycopg.Connection, *, policy_ids: list[int] | None = None,
                    top_sources: int = TOP_SOURCES, depth: int = BM25_DEPTH, progress: bool = True,
                    commit: bool = True) -> dict:
    """Refresh the similarity links (source_source) of every 國家施政計畫 chapter, or of these plans' chapters.

    A plan's single top 10 is decided by its longest chapters; each chapter's own top 10 judged far
    better (link-data-plan.md, "Per-chapter linking"). The plan-level policy_source / policy_policy
    links are not touched. As in ``relate``: commits after each chapter (unless ``commit`` is
    false), a re-run converges, and rows found by anything but 'similarity' are never touched.
    """

    import sys
    import time

    rebuild_bm25_index(conn)
    if commit:
        conn.commit()
    own, texts = load_policies(conn)
    unofficial = unofficial_sources(conn)
    chapters = load_chapters(conn, own)
    if policy_ids is not None:
        wanted = set().union(*(own.get(p, set()) for p in policy_ids))
        chapters = {c: skip for c, skip in chapters.items() if c in wanted}
    totals = {"added": 0, "updated": 0, "removed": 0}
    skipped = queries = 0
    started = time.monotonic()
    for done, chapter_id in enumerate(sorted(chapters), 1):
        for attempt in range(1, DEADLOCK_RETRIES + 1):
            try:
                links, used = relate_chapter(conn, chapter_id, chapters[chapter_id], texts,
                                             top_sources=top_sources, depth=depth, unofficial=unofficial)
                with conn.cursor() as cursor:
                    counts = _replace(cursor, "source_source", "related_source_id", chapter_id, links,
                                      owner="source_id")
                if commit:
                    conn.commit()
                break
            except psycopg.errors.DeadlockDetected:
                # A concurrent TRUNCATE ... CASCADE (a test fixture on the shared dev database) locks
                # source, then chunk; this chapter holds chunk and needs source for the FK check.
                # Postgres cancels one side: redo the chapter (only when this run owns the transaction).
                if not commit or attempt == DEADLOCK_RETRIES:
                    raise
                conn.rollback()
                print(f"relate --chapters: deadlock on source {chapter_id}, retrying ({attempt})",
                      file=sys.stderr, flush=True)
                time.sleep(attempt)
        skipped += used == 0
        queries += used
        for key, value in counts.items():
            totals[key] += value
        if progress:
            elapsed = time.monotonic() - started
            print(f"relate --chapters: {done}/{len(chapters)} source {chapter_id} ({used} query chunks) "
                  f"{elapsed:.0f}s elapsed", file=sys.stderr, flush=True)
    return {"method": "bm25", "chapters": len(chapters), "without_chunks": skipped, "query_chunks": queries,
            "top_sources": top_sources, "depth": depth, "seconds": round(time.monotonic() - started, 1),
            "source_source": totals}
