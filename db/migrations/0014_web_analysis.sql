-- Up Migration
CREATE TABLE app_analysis (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
	title text NOT NULL,
	input text NOT NULL,
	policy_id bigint REFERENCES policy(id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_analysis_history ON app_analysis(account_id, created_at DESC, id DESC);

CREATE TABLE app_ai_usage (
	usage_day date PRIMARY KEY,
	requests int NOT NULL CHECK (requests > 0)
);

ALTER TABLE generated_page ADD COLUMN search_embedding vector(1024);
CREATE INDEX generated_page_embedding ON generated_page USING hnsw (search_embedding vector_cosine_ops);

-- Down Migration
DROP INDEX generated_page_embedding;
ALTER TABLE generated_page DROP COLUMN search_embedding;
DROP TABLE app_ai_usage;
DROP TABLE app_analysis;
