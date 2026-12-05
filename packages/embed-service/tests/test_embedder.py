import math

from embed_service.embedder import DIM, FakeEmbedder


def test_fake_embeddings_are_dim_wide_and_unit_norm():
    [vector] = FakeEmbedder().embed(["新竹先導公車"])
    assert len(vector) == DIM
    assert math.isclose(math.sqrt(sum(x * x for x in vector)), 1.0, rel_tol=1e-9)


def test_fake_embeddings_are_deterministic_and_text_dependent():
    embedder = FakeEmbedder()
    same_a = embedder.embed(["食品安全衛生管理法"])[0]
    same_b = embedder.embed(["食品安全衛生管理法"])[0]
    other = embedder.embed(["個人資料保護法"])[0]
    assert same_a == same_b  # same text -> same vector
    assert same_a != other  # different text -> different vector


def test_embed_handles_a_batch():
    vectors = FakeEmbedder().embed(["a", "b", "c"])
    assert len(vectors) == 3 and all(len(v) == DIM for v in vectors)
