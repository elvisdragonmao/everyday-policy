-- Up Migration
ALTER TABLE ai_setting ADD COLUMN effort text CHECK (effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));

-- Down Migration
ALTER TABLE ai_setting DROP COLUMN effort;
