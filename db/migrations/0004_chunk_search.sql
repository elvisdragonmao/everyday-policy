-- Up Migration

-- 300-500 character pieces of every policy, law article and source: the only table search runs
-- on. owner_type/owner_id is polymorphic (policy | law_article | source), so no foreign key.
CREATE TABLE chunk (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_type text NOT NULL,
    owner_id   bigint NOT NULL,
    seq        integer NOT NULL,
    text       text NOT NULL,
    embedding  vector(1024)
);
CREATE INDEX chunk_owner ON chunk (owner_type, owner_id);

-- BM25 keyword search with the Jieba tokenizer. Jieba's dictionary is Simplified-trained, so the
-- Jieba-vs-chinese_compatible choice is re-tested on real Traditional-Chinese documents later;
-- Jieba is the default (see PLAN.md section 2).
CREATE INDEX chunk_search ON chunk
USING paradedb (id, (text::pdb.jieba)) WITH (key_field = 'id');

-- Vector similarity over the Qwen3-Embedding-0.6B output; cosine distance, HNSW.
CREATE INDEX chunk_embedding ON chunk USING hnsw (embedding vector_cosine_ops);

-- Down Migration

DROP TABLE IF EXISTS chunk;
