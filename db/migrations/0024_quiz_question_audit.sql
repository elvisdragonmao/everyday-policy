-- Up Migration

-- The independent audit of a written question (prompts/quiz-audit.md), as for crisis_card in 0023:
-- one finding per check and a verdict (approved, revision_required, pending_review, rejected).
ALTER TABLE quiz_question
	ADD COLUMN audit jsonb,
	ADD COLUMN audit_status text CHECK (audit_status IN ('approved', 'revision_required', 'pending_review', 'rejected')),
	ADD COLUMN audit_model text,
	ADD COLUMN audit_prompt text,
	ADD COLUMN audited_at timestamptz;

-- Down Migration
ALTER TABLE quiz_question
	DROP COLUMN audited_at,
	DROP COLUMN audit_prompt,
	DROP COLUMN audit_model,
	DROP COLUMN audit_status,
	DROP COLUMN audit;
