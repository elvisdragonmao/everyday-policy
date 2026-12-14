-- Up Migration

-- One 政策時光機 card: a dated event in a law's history (from 全國法規資料庫 LawHistories), told as
-- before / the change / now, from selection to review. Statuses as for quiz_question; the audit columns
-- as for crisis_card (0023).
CREATE TABLE timeline_card (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	policy_id bigint NOT NULL REFERENCES policy(id) ON DELETE CASCADE,
	law_id bigint NOT NULL REFERENCES law(id) ON DELETE CASCADE,
	status text NOT NULL CHECK (status IN ('candidate', 'rejected', 'pending_review', 'approved')),
	selection jsonb NOT NULL,
	content_json jsonb,
	cited_ids text[] NOT NULL DEFAULT '{}',
	policy_ids bigint[] NOT NULL DEFAULT '{}',
	issues text[] NOT NULL DEFAULT '{}',
	rejection_reason text,
	model text,
	prompt text,
	audit jsonb,
	audit_status text CHECK (audit_status IN ('approved', 'revision_required', 'pending_review', 'rejected')),
	audit_model text,
	audit_prompt text,
	audited_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	reviewed_at timestamptz
);
-- A policy has at most one card in play; a rejected one can be followed by a new selection.
CREATE UNIQUE INDEX timeline_card_policy ON timeline_card(policy_id) WHERE status <> 'rejected';
CREATE INDEX timeline_card_status ON timeline_card(status, updated_at DESC);

-- Down Migration
DROP TABLE timeline_card;
