-- Up Migration
ALTER TABLE photo_cover ADD COLUMN series_key text UNIQUE;
ALTER TABLE photo_cover ADD COLUMN visual_hash bit(64);

-- Down Migration
ALTER TABLE photo_cover DROP COLUMN series_key, DROP COLUMN visual_hash;
