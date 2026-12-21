-- Up Migration
ALTER TABLE ai_setting DROP CONSTRAINT ai_setting_provider_check;
ALTER TABLE ai_setting ADD CONSTRAINT ai_setting_provider_check
    CHECK (provider IN ('claude', 'codex', 'openai', 'anthropic'));

-- Down Migration
-- Switch API tasks back to a CLI before downgrading. Preserve settings if the check fails.
ALTER TABLE ai_setting DROP CONSTRAINT ai_setting_provider_check;
ALTER TABLE ai_setting ADD CONSTRAINT ai_setting_provider_check
    CHECK (provider IN ('claude', 'codex'));
