-- Up Migration

-- AI-written summaries (生總結), kept apart from official text. `source.summary` holds the crawler's
-- official title/description and is never overwritten; the AI's per-source summary lives here, named
-- as AI output, with the model that wrote it and the hash of the evidence it was written from.
CREATE TABLE source_ai_summary (
    source_id   bigint PRIMARY KEY REFERENCES source (id) ON DELETE CASCADE,
    summary     text NOT NULL,
    input_hash  text NOT NULL,
    model       text NOT NULL,
    -- numbers in the summary that do not appear in the source text: kept for review, never hidden
    unverified  text[] NOT NULL DEFAULT '{}',
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Content-addressed memo of every summarization call (section, source and policy layers), keyed by
-- the hash of prompt version + input. Makes long layered runs resumable and dedupes identical
-- inputs (e.g. a plan's 草案版 and 核定版 sharing ministry PDFs).
CREATE TABLE summary_cache (
    input_hash  text PRIMARY KEY,
    output      text NOT NULL,
    model       text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Same review flag for the policy-level summary (short_summary / full_summary).
ALTER TABLE policy ADD COLUMN summary_unverified text[] NOT NULL DEFAULT '{}';

-- Down Migration

ALTER TABLE policy DROP COLUMN IF EXISTS summary_unverified;
DROP TABLE IF EXISTS summary_cache;
DROP TABLE IF EXISTS source_ai_summary;
