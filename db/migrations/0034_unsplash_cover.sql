-- Up Migration
CREATE TABLE unsplash_cover_use (
    photo_id text PRIMARY KEY
);

-- Down Migration
DROP TABLE unsplash_cover_use;
