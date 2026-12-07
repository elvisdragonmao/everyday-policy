-- Up Migration

-- Paragraph chunking (內文切成 paragraph): each chunk points back to the source paragraph it came
-- from (從 paragraph 對回文件 paragraph), so a retrieved chunk is traceable to its exact place.
-- An integer paragraph index into the cleaned Markdown is the simplest anchor (see db-schema.md).
ALTER TABLE chunk ADD COLUMN source_paragraph integer;

-- AI-drawn charts (丟給 AI 畫圖表) stored alongside the generated page.
ALTER TABLE generated_page ADD COLUMN chart_json jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Down Migration

ALTER TABLE generated_page DROP COLUMN IF EXISTS chart_json;
ALTER TABLE chunk DROP COLUMN IF EXISTS source_paragraph;
