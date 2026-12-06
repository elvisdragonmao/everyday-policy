"""Link scoring (Stage 5): the candidate methods and the evaluation's metrics, on synthetic vectors."""

from __future__ import annotations

import numpy as np
import pytest

from pipeline import relate, relate_eval


def _unit(*xs: float) -> np.ndarray:
    v = np.array(xs, dtype=np.float32)
    return v / np.linalg.norm(v)


def make_corpus(docs: dict[int, list[np.ndarray]]) -> relate.Corpus:
    rows = [(doc, v) for doc in sorted(docs) for v in docs[doc]]
    owners = np.array([d for d, _ in rows], dtype=np.int64)
    doc_ids, doc_starts, chunk_doc = np.unique(owners, return_index=True, return_inverse=True)
    return relate.Corpus(np.arange(len(rows), dtype=np.int64), [f"t{i}" for i in range(len(rows))],
                         np.stack([v for _, v in rows]), doc_ids, doc_starts, chunk_doc)


TEMPLATE = _unit(1, 0, 0, 0)  # a form legend every plan repeats
TOPIC = _unit(0, 1, 0, 0)  # what the policy is actually about
OTHER = _unit(0, 0, 1, 0)


@pytest.fixture
def corpus():
    # 1 = the policy's own source: a template chunk + a topical chunk
    # 2 = shares only the template;  3 = about the same topic;  4..6 = more plans carrying the template
    return make_corpus({
        1: [TEMPLATE, TOPIC],
        2: [TEMPLATE, OTHER],
        3: [_unit(0, 1, 0.3, 0), OTHER],
        4: [TEMPLATE, OTHER], 5: [TEMPLATE, OTHER], 6: [TEMPLATE, OTHER],
    })


def test_idf_down_weights_chunks_copied_across_documents(corpus):
    idf = corpus.idf()
    template_rows = [0, 2, 6, 8, 10]
    assert idf[template_rows].max() < idf[1]  # the template weighs less than the unique topical chunk
    assert np.allclose(idf[template_rows], idf[0])  # every copy gets the same weight


def test_best_single_chunk_is_fooled_by_a_shared_template(corpus):
    ranked = relate.rank(None, corpus, "maxp", {1})
    assert ranked[0][0] == 2  # an exact template copy beats the topical document


def test_idf_late_interaction_ranks_the_topical_document_first(corpus):
    ranked = relate.rank(None, corpus, "maxsim_idf", {1})
    assert ranked[0][0] == 3
    assert {d for d, _ in ranked} == {2, 3, 4, 5, 6}  # own source excluded


def test_rankings_are_deterministic_with_id_tie_break(corpus):
    ranked = relate.rank(None, corpus, "maxsim", {1})
    assert ranked == relate.rank(None, corpus, "maxsim", {1})
    tied = [d for d, s in ranked if abs(s - ranked[-1][1]) < 1e-9]
    assert tied == sorted(tied)


def test_rrf_fuses_by_rank():
    fused = relate.rrf([(1, 0.9), (2, 0.8)], [(2, 5.0), (3, 1.0)], k=60)
    assert [d for d, _ in fused] == [2, 1, 3]


def test_cache_reuses_rankings(corpus):
    cache: dict = {}
    first = relate.rank(None, corpus, "maxsim_idf", {1}, cache=cache)
    assert relate.rank(None, corpus, "maxsim_idf", {1}, cache=cache) is first


# ---- metrics ----


def test_ndcg_and_precision():
    grades = {1: 3, 2: 0, 3: 2, 4: 1}
    assert relate_eval.ndcg_at([1, 3, 4, 2], grades) == pytest.approx(1.0)
    worse = relate_eval.ndcg_at([2, 4, 3, 1], grades)
    assert 0 < worse < 1
    m = relate_eval.metrics([1, 2, 9], grades)
    assert m["p@10"] == pytest.approx(0.1)  # one relevant (grade ≥ 2) in the top 10
    assert m["recall@10"] == pytest.approx(0.5)  # of the two relevant documents in the pool
    assert m["unjudged@10"] == 1 and m["noise@10"] == pytest.approx(0.2)  # 2 graded 0, 9 unjudged → 0


def test_randomization_test_and_bootstrap():
    a = [0.9, 0.8, 0.85, 0.95, 0.9, 0.88, 0.92, 0.87, 0.91, 0.89]
    assert relate_eval.randomization_p(a, a) == pytest.approx(1.0)
    assert relate_eval.randomization_p(a, [x - 0.3 for x in a]) < 0.01
    low, high = relate_eval.bootstrap_ci(a)
    assert low <= np.mean(a) <= high


def test_kappa():
    assert relate_eval.cohen_kappa([0, 1, 2, 3], [0, 1, 2, 3]) == pytest.approx(1.0)
    assert relate_eval.cohen_kappa([0, 1, 2, 3], [0, 1, 2, 2], weights="quadratic") > \
        relate_eval.cohen_kappa([0, 1, 2, 3], [3, 2, 1, 0], weights="quadratic")


def test_parse_judgment():
    assert relate_eval.parse_judgment('{"grade": 2, "reason": "同一議題"}') == (2, "同一議題")
    assert relate_eval.parse_judgment('```json\n{"grade":3,"reason":"同一計畫"}\n```') == (3, "同一計畫")
    assert relate_eval.parse_judgment("無法判斷") is None
