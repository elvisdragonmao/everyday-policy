-- Up Migration

-- One vector column per embedding model, so models can be compared without re-embedding (the slow
-- step). The infra column becomes the Qwen3 one; Gemini Embedding 2 (AI Studio, 1024-d via
-- outputDimensionality, auto-normalized) gets its own. A new model = a new embedding_<key> column.
--
-- Embedding is store-only: the always-on HNSW index is dropped, and `pipeline index` builds
-- chunk_embedding_<key>_hnsw on demand for the model actually being searched (relate ensures it).
-- Bulk backfills then pay no per-row index maintenance, and unused models stay unindexed.
DROP INDEX IF EXISTS chunk_embedding;
ALTER TABLE chunk RENAME COLUMN embedding TO embedding_qwen3;
ALTER TABLE chunk ADD COLUMN embedding_gemini2 vector(1024);

-- Down Migration

DROP INDEX IF EXISTS chunk_embedding_gemini2_hnsw;
DROP INDEX IF EXISTS chunk_embedding_qwen3_hnsw;
ALTER TABLE chunk DROP COLUMN IF EXISTS embedding_gemini2;
ALTER TABLE chunk RENAME COLUMN embedding_qwen3 TO embedding;
CREATE INDEX chunk_embedding ON chunk USING hnsw (embedding vector_cosine_ops);
