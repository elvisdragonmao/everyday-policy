-- Up Migration
-- A page generated from a user's question. It can cover several policies, so it is not keyed by one.
CREATE TABLE question_page (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	title text NOT NULL,
	question text NOT NULL,
	aspect text,
	intent text NOT NULL CHECK (intent IN ('analysis', 'overview')),
	category text NOT NULL,
	policy_ids bigint[] NOT NULL DEFAULT '{}',
	content_json jsonb NOT NULL,
	search_text text NOT NULL,
	model text NOT NULL,
	prompt_version text NOT NULL,
	created_by bigint REFERENCES app_account(id) ON DELETE SET NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX question_page_latest ON question_page(created_at DESC, id DESC);
CREATE INDEX question_page_creator ON question_page(created_by, created_at DESC);
CREATE INDEX question_page_policies ON question_page USING gin (policy_ids);
CREATE INDEX question_page_search ON question_page USING paradedb (id, (search_text::pdb.jieba)) WITH (key_field = 'id');

-- Which signed-in provider and model each AI task uses; chosen in the admin panel.
CREATE TABLE ai_setting (
	task text PRIMARY KEY CHECK (task IN ('analysis', 'generation')),
	provider text NOT NULL CHECK (provider IN ('claude', 'codex')),
	model text CHECK (model ~ '^[A-Za-z0-9_.:-]{1,64}$'),
	updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app_analysis ADD COLUMN question_page_id bigint REFERENCES question_page(id) ON DELETE SET NULL;

-- Down Migration
ALTER TABLE app_analysis DROP COLUMN question_page_id;
DROP TABLE ai_setting;
DROP TABLE question_page;
