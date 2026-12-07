-- Up Migration

-- Summaries are written once per changed policy and cached, never regenerated at query time
-- (plan §5). These columns key that cache: summary_input_hash is the hash of the evidence the
-- summary was written from, so the summarize stage skips a policy whose evidence is unchanged and
-- rewrites one whose evidence moved. summary_model records which model wrote it.
ALTER TABLE policy ADD COLUMN summary_input_hash text;
ALTER TABLE policy ADD COLUMN summary_model text;

-- Down Migration

ALTER TABLE policy DROP COLUMN IF EXISTS summary_model;
ALTER TABLE policy DROP COLUMN IF EXISTS summary_input_hash;
