-- Up Migration

-- 全國法規資料庫 keeps repealed laws and orders (LawAbandonNote): about a quarter of them. They are
-- loaded so old documents that cite them still link, and flagged here so pages can tell them apart.
-- Not law.progress: that column is reserved for legislative progress (立法院議案, 行政院進行中法案).
ALTER TABLE law ADD COLUMN abandoned boolean NOT NULL DEFAULT false;

-- Down Migration

ALTER TABLE law DROP COLUMN IF EXISTS abandoned;
