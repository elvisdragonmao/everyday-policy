-- Up Migration

-- ParadeDB BM25 search and pgvector. pg_search needs pgvector present; create both explicitly.
CREATE EXTENSION IF NOT EXISTS pg_search;
CREATE EXTENSION IF NOT EXISTS vector;

-- Down Migration

DROP EXTENSION IF EXISTS vector;
DROP EXTENSION IF EXISTS pg_search;
