-- Up Migration

-- The independent audit of a written card (prompts/crisis-audit.md): one finding per check, and a verdict.
-- approved: supported and fit to publish (a person still approves it); revision_required: fixable from the
-- data at hand, so the next `cards generate --id` gets the findings as feedback; pending_review: ambiguous
-- or conflicting data, for a person to judge; rejected: no reliable source or no real link to the trouble.
ALTER TABLE crisis_card
	ADD COLUMN audit jsonb,
	ADD COLUMN audit_status text CHECK (audit_status IN ('approved', 'revision_required', 'pending_review', 'rejected')),
	ADD COLUMN audit_model text,
	ADD COLUMN audit_prompt text,
	ADD COLUMN audited_at timestamptz;

-- Down Migration
ALTER TABLE crisis_card
	DROP COLUMN audited_at,
	DROP COLUMN audit_prompt,
	DROP COLUMN audit_model,
	DROP COLUMN audit_status,
	DROP COLUMN audit;
