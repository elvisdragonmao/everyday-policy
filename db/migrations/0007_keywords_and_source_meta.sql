-- Up Migration

-- Bold runs pulled from each cleaned document (抓粗體), stored per owner, feeding keyword search and
-- the link step. Polymorphic owner (policy | law_article | source), like chunk. Separate from
-- policy.plain_keywords (free-text keywords on a policy); this is per-document extracted terms.
CREATE TABLE keyword (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_type text NOT NULL,
    owner_id   bigint NOT NULL,
    term       text NOT NULL,
    weight     real
);
CREATE INDEX keyword_term ON keyword (term);
CREATE INDEX keyword_owner ON keyword (owner_type, owner_id);

-- Type-specific fields that have no column of their own, e.g. a Threads comment's 板 and author.
ALTER TABLE source ADD COLUMN meta jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Tell embedding-similarity links apart from Gemma-authored ('llm') ones. The relation step records
-- Top-N similarity links as 'similarity'. ADD VALUE only adds it; the value cannot be *used* in the
-- same transaction, so this migration just declares it and the relation step is the first to write
-- it. Postgres cannot drop an enum value, so the Down migration leaves it in place.
ALTER TYPE found_by ADD VALUE IF NOT EXISTS 'similarity' BEFORE 'llm';

-- Down Migration

ALTER TABLE source DROP COLUMN IF EXISTS meta;
DROP TABLE IF EXISTS keyword;
-- Note: the 'similarity' value added to the found_by enum cannot be removed by Postgres and is
-- intentionally left in place on rollback.
