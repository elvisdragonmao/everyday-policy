-- Up Migration

-- How to use a remedy from the curated catalog (packages/crawler/src/crawler/data/remedies.json).
-- The remedy itself is a policy row (measure_type '救濟管道') whose policy_law rows name the articles it rests on.
CREATE TABLE policy_remedy (
	policy_id bigint PRIMARY KEY REFERENCES policy(id) ON DELETE CASCADE,
	summary text NOT NULL,
	channel text NOT NULL,
	domains text[] NOT NULL,
	checked_on date NOT NULL
);

-- One 人生慘局卡 per news story, from screening to review. screened_out: the story does not fit a card;
-- candidate: screened in, no card yet; rejected: the card step or a reviewer turned it down;
-- pending_review: a card waits for a person; approved: shown in 本日抽卡.
CREATE TABLE crisis_card (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	source_id bigint NOT NULL UNIQUE REFERENCES source(id) ON DELETE CASCADE,
	status text NOT NULL CHECK (status IN ('screened_out', 'candidate', 'rejected', 'pending_review', 'approved')),
	life_domain text,
	crisis_type text CHECK (crisis_type ~ '^[A-H]$'),
	screening jsonb NOT NULL,
	content_json jsonb,
	cited_ids text[] NOT NULL DEFAULT '{}',
	policy_ids bigint[] NOT NULL DEFAULT '{}',
	issues text[] NOT NULL DEFAULT '{}',
	rejection_reason text,
	screen_model text,
	screen_prompt text,
	card_model text,
	card_prompt text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	reviewed_at timestamptz
);
CREATE INDEX crisis_card_status ON crisis_card(status, updated_at DESC);
CREATE INDEX crisis_card_category ON crisis_card(life_domain, crisis_type);

-- Down Migration
DROP TABLE crisis_card;
DROP TABLE policy_remedy;
