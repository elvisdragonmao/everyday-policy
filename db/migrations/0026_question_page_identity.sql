-- Up Migration
ALTER TABLE question_page ADD COLUMN publication_key text;
CREATE UNIQUE INDEX question_page_publication_key ON question_page(publication_key);

-- Down Migration
DROP INDEX question_page_publication_key;
ALTER TABLE question_page DROP COLUMN publication_key;
