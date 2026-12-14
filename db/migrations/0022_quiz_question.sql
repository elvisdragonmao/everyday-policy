-- Up Migration

-- One 每日一政策 question about one policy, from selection to review. candidate: selected, no question yet;
-- rejected: the model (data too thin, no everyday scenario), the checks or a reviewer turned it down;
-- pending_review: a question waits for a person; approved: served as 每日一政策.
CREATE TABLE quiz_question (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	policy_id bigint NOT NULL REFERENCES policy(id) ON DELETE CASCADE,
	status text NOT NULL CHECK (status IN ('candidate', 'rejected', 'pending_review', 'approved')),
	life_domain text,
	question_type text CHECK (question_type ~ '^[A-D]$'),
	policy_status text CHECK (policy_status IN ('現行', '已通過未施行', '草案', '提案', '討論中', '已廢止')),
	status_as_of date,
	selection jsonb NOT NULL,
	content_json jsonb,
	cited_ids text[] NOT NULL DEFAULT '{}',
	policy_ids bigint[] NOT NULL DEFAULT '{}',
	issues text[] NOT NULL DEFAULT '{}',
	rejection_reason text,
	model text,
	prompt text,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	reviewed_at timestamptz
);
-- A policy has at most one question in play; a rejected one can be followed by a new selection.
CREATE UNIQUE INDEX quiz_question_policy ON quiz_question(policy_id) WHERE status <> 'rejected';
CREATE INDEX quiz_question_status ON quiz_question(status, updated_at DESC);

-- Down Migration
DROP TABLE quiz_question;
