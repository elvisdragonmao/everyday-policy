-- Up Migration

-- The articles a law-name link cites (Stage 4, `pipeline link`): 民法第184條 links the source to
-- 民法 and records '184' here. Codes: '184' (第184條), '10-2' (第10條之2), '3~5' (第3條至第5條).
-- Kept on the law-level link because article rows (law_article) are not loaded this round; the
-- laws stack can resolve these codes to law_article ids later.
ALTER TABLE source_law ADD COLUMN articles text[] NOT NULL DEFAULT '{}';
ALTER TABLE policy_law ADD COLUMN articles text[] NOT NULL DEFAULT '{}';

-- Down Migration

ALTER TABLE policy_law DROP COLUMN IF EXISTS articles;
ALTER TABLE source_law DROP COLUMN IF EXISTS articles;
