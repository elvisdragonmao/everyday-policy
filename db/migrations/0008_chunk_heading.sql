-- Up Migration

-- The chunk's Markdown heading path, kept as metadata — NOT embedded. Chunking splits on headings
-- (good, noise-free boundaries), but the heading path is stored here rather than prepended to `text`,
-- so the embedded/BM25'd body stays the clean semantic unit (repeated headings would pull every
-- chunk's vector toward the title). Available for citation, display and filtering.
ALTER TABLE chunk ADD COLUMN heading text;

-- Down Migration

ALTER TABLE chunk DROP COLUMN IF EXISTS heading;
