-- Up Migration
CREATE TABLE photo_cover (
    key text PRIMARY KEY CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
    category text NOT NULL,
    keywords text[] NOT NULL,
    alt text NOT NULL,
    credit text NOT NULL,
    credit_url text NOT NULL,
    checksum text NOT NULL
);

-- Down Migration
DROP TABLE photo_cover;
