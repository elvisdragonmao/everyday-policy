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


# ---------------------------------------------------------------- pipeline relate (DB)

from pipeline import chunk as chunk_stage  # noqa: E402
from test_chunk import add_social_post, insert_source_markdown  # noqa: E402


def _policy_with(conn, name: str, markdowns: list[str]) -> tuple[int, list[int]]:
    sources = [insert_source_markdown(conn, md, url=f"https://example.gov.tw/{name}/{i}")
               for i, md in enumerate(markdowns)]
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES (%s, '全國') RETURNING id", (name,))
        policy_id = cur.fetchone()[0]
        for sid in sources:
            cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'manual')",
                        (policy_id, sid))
    return policy_id, sources


def _links(conn, table: str, column: str) -> dict[tuple[int, int], str]:
    with conn.cursor() as cur:
        cur.execute(f"SELECT policy_id, {column}, found_by::text FROM {table}")
        return {(p, o): f for p, o, f in cur.fetchall()}


def _corpus(conn):
    rent, rent_src = _policy_with(conn, "租金補貼", ["擴大租金補貼，協助青年租屋，每月補貼租金三千元。"])
    youth, youth_src = _policy_with(conn, "青年租屋", ["青年租屋補貼加碼，租金補貼對象擴大至單身青年。"])
    fire, fire_src = _policy_with(conn, "消防", ["消防局推動住宅用火災警報器裝設"])  # no ，。: Jieba keeps punctuation as tokens
    chunk_stage.chunk(conn)
    return (rent, rent_src), (youth, youth_src), (fire, fire_src)


def test_relate_links_documents_and_policies_by_bm25_and_skips_own_sources(conn):
    (rent, rent_src), (youth, youth_src), (fire, fire_src) = _corpus(conn)
    report = relate.relate(conn, progress=False, commit=False)
    sources = _links(conn, "policy_source", "source_id")
    assert sources[(rent, youth_src[0])] == "similarity"
    assert (rent, fire_src[0]) not in sources  # shares no terms: never retrieved, never linked
    assert sources[(rent, rent_src[0])] == "manual"  # own source untouched, not re-linked
    policies = _links(conn, "policy_policy", "related_policy_id")
    assert policies[(rent, youth)] == "similarity" and policies[(youth, rent)] == "similarity"
    assert (rent, fire) not in policies and (rent, rent) not in policies
    assert report["policy_source"]["added"] == sum(f == "similarity" for f in sources.values())


def test_relate_scores_lie_in_unit_interval_and_rank_the_closer_document_first(conn):
    (rent, _), (youth, youth_src), _ = _corpus(conn)
    loose = insert_source_markdown(conn, "協助青年就業。", url="https://example.gov.tw/loose")
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES ('就業', '全國') RETURNING id")
        cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by) VALUES (%s, %s, 'manual')",
                    (cur.fetchone()[0], loose))
    chunk_stage.chunk(conn)
    own, texts = relate.load_policies(conn)
    links = relate.relate_policy(conn, rent, own, texts)
    assert [doc for doc, _ in links.sources][:2] == [youth_src[0], loose]
    assert all(0 < score <= 1 for _, score in links.sources)


def test_relate_is_a_refresh_and_never_touches_other_methods(conn):
    (rent, _), (youth, youth_src), (fire, fire_src) = _corpus(conn)
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy_source (policy_id, source_id, found_by, score) "
                    "VALUES (%s, %s, 'similarity', 0.5)", (rent, fire_src[0]))  # stale similarity link
        cur.execute("INSERT INTO policy_policy (policy_id, related_policy_id, found_by) VALUES (%s, %s, 'llm')",
                    (rent, fire))
    first = relate.relate(conn, progress=False, commit=False)
    assert first["policy_source"]["removed"] == 1
    sources = _links(conn, "policy_source", "source_id")
    assert (rent, fire_src[0]) not in sources
    assert _links(conn, "policy_policy", "related_policy_id")[(rent, fire)] == "llm"  # kept
    again = relate.relate(conn, progress=False, commit=False)
    assert all(again[t] == {"added": 0, "updated": 0, "removed": 0} for t in ("policy_source", "policy_policy"))
    # found links are never mistaken for a policy's own sources (the query and the exclusion)
    own, _ = relate.load_policies(conn)
    assert own[rent] == set(_corpus_own(conn, rent))


def _corpus_own(conn, policy_id: int) -> list[int]:
    with conn.cursor() as cur:
        cur.execute("SELECT source_id FROM policy_source WHERE policy_id = %s AND found_by = 'manual'", (policy_id,))
        return [r[0] for r in cur.fetchall()]


def test_policy_without_chunks_gets_no_links(conn):
    with conn.cursor() as cur:
        cur.execute("INSERT INTO policy (name, region) VALUES ('空', '全國') RETURNING id")
    report = relate.relate(conn, progress=False, commit=False)
    assert report["without_chunks"] == 1 and report["policy_source"]["added"] == 0


def test_social_posts_are_neither_query_nor_candidate(conn):
    (rent, rent_src), (youth, youth_src), (fire, fire_src) = _corpus(conn)
    # A post on the 消防 policy that shares the 租金補貼 policy's terms. If it were the policy's own,
    # 消防 would query with it and link 租金補貼; if it were a candidate, 租金補貼 would link the post.
    post = add_social_post(conn, fire, "租金補貼 青年租屋 補貼租金")
    chunk_stage.chunk(conn)
    own, texts = relate.load_policies(conn)
    assert own[fire] == set(fire_src) and post in texts  # chunked, but not one of the policy's own
    relate.relate(conn, progress=False, commit=False)
    sources = _links(conn, "policy_source", "source_id")
    assert all(source != post for (_, source), found_by in sources.items() if found_by == "similarity")
    assert (fire, rent_src[0]) not in sources
    assert sources[(fire, post)] == "keyword"  # the crawler's link is untouched


def test_rebuild_bm25_index_leaves_one_segment_and_stable_scores(conn):
    _corpus(conn)
    relate.rebuild_bm25_index(conn)
    assert relate.bm25_segments(conn) == 1
    own, texts = relate.load_policies(conn)
    first = {p: relate.relate_policy(conn, p, own, texts).sources for p in own}
    relate.rebuild_bm25_index(conn)
    assert {p: relate.relate_policy(conn, p, own, texts).sources for p in own} == first


# ---------------------------------------------------------------- pipeline relate --chapters (DB)


def _national_plan(conn, name: str, chapters: list[str]) -> tuple[int, list[int]]:
    """A 國家施政計畫 policy whose sources are its ministry chapters, as the crawler stores them."""

    plan, sources = _policy_with(conn, name, chapters)
    with conn.cursor() as cur:
        cur.execute("UPDATE raw_document SET source_name = %s WHERE id IN "
                    "(SELECT raw_document_id FROM source WHERE id = ANY(%s))", (relate.NATIONAL_PLANS, sources))
    return plan, sources


def _source_links(conn) -> dict[tuple[int, int], str]:
    with conn.cursor() as cur:
        cur.execute("SELECT source_id, related_source_id, found_by::text FROM source_source")
        return {(s, r): f for s, r, f in cur.fetchall()}


def _chapters_corpus(conn):
    # Each plan's 內政部 chapter shares terms with its sibling 教育部 chapter, so skipping the plan matters.
    plan_112, (edu_112, home_112) = _national_plan(conn, "112年度施政計畫", [
        "# 教育部112年度施政計畫\n\n充實學校師資 推動雙語教育 補助學生住宿",
        "# 內政部112年度施政計畫\n\n推動社會住宅 擴大租金補貼 補助學生住宿"])
    plan_113, (edu_113, home_113) = _national_plan(conn, "113年度施政計畫", [
        "# 教育部113年度施政計畫\n\n充實學校師資 推動雙語教育",
        "# 內政部113年度施政計畫\n\n推動社會住宅 擴大租金補貼"])
    rent, rent_src = _policy_with(conn, "租金補貼", ["擴大租金補貼 協助青年租屋"])
    chunk_stage.chunk(conn)
    return {"plan_112": plan_112, "plan_113": plan_113, "edu_112": edu_112, "home_112": home_112,
            "edu_113": edu_113, "home_113": home_113, "rent": rent, "rent_src": rent_src[0]}


def test_chapters_link_by_their_own_text_and_skip_their_plan(conn):
    c = _chapters_corpus(conn)
    report = relate.relate_chapters(conn, progress=False, commit=False)
    links = _source_links(conn)
    assert report["chapters"] == 4  # the 租金補貼 policy's source is not a chapter
    assert links[(c["edu_112"], c["edu_113"])] == "similarity"
    assert links[(c["home_112"], c["home_113"])] == "similarity"
    assert links[(c["home_113"], c["rent_src"])] == "similarity"  # a concrete policy's document
    assert (c["edu_112"], c["home_112"]) not in links  # a sibling chapter of the same plan: never linked
    assert (c["home_112"], c["edu_112"]) not in links
    assert all(source != c["rent_src"] for source, _ in links)
    assert report["source_source"]["added"] == len(links)


def test_chapter_links_leave_plan_links_alone_and_converge(conn):
    c = _chapters_corpus(conn)
    before = _links(conn, "policy_source", "source_id"), _links(conn, "policy_policy", "related_policy_id")
    with conn.cursor() as cur:
        cur.execute("INSERT INTO source_source (source_id, related_source_id, found_by, score) "
                    "VALUES (%s, %s, 'similarity', 0.5)", (c["edu_113"], c["home_113"]))  # stale: same plan
        cur.execute("INSERT INTO source_source (source_id, related_source_id, found_by) VALUES (%s, %s, 'manual')",
                    (c["edu_112"], c["home_112"]))
    first = relate.relate_chapters(conn, progress=False, commit=False)
    assert first["source_source"]["removed"] == 1
    links = _source_links(conn)
    assert (c["edu_113"], c["home_113"]) not in links
    assert links[(c["edu_112"], c["home_112"])] == "manual"  # kept
    assert (_links(conn, "policy_source", "source_id"), _links(conn, "policy_policy", "related_policy_id")) == before
    again = relate.relate_chapters(conn, progress=False, commit=False)
    assert again["source_source"] == {"added": 0, "updated": 0, "removed": 0}


def test_chapters_of_chosen_plans_only_and_never_social_posts(conn):
    c = _chapters_corpus(conn)
    post = add_social_post(conn, c["rent"], "推動社會住宅 擴大租金補貼 充實學校師資")
    chunk_stage.chunk(conn)
    report = relate.relate_chapters(conn, policy_ids=[c["plan_113"]], progress=False, commit=False)
    links = _source_links(conn)
    assert report["chapters"] == 2 and {source for source, _ in links} == {c["edu_113"], c["home_113"]}
    assert all(related != post for _, related in links)
