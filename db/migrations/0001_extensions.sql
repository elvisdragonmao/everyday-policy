-- Up Migration

-- ParadeDB BM25 search and pgvector. pg_search needs pgvector present; create both explicitly.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_search;

-- Down Migration

DROP EXTENSION IF EXISTS pg_search;
DROP EXTENSION IF EXISTS vector;
