-- Up Migration
ALTER TABLE photo_cover ADD COLUMN source_id text UNIQUE;
ALTER TABLE photo_cover ADD COLUMN license text;
ALTER TABLE photo_cover ADD COLUMN license_url text;
CREATE UNIQUE INDEX live_photo_checksum ON photo_cover(checksum) WHERE source_id IS NOT NULL;

-- Down Migration
DROP INDEX live_photo_checksum;
ALTER TABLE photo_cover DROP COLUMN source_id, DROP COLUMN license, DROP COLUMN license_url;
