-- Up Migration
CREATE TABLE policy_cover (
	policy_id bigint PRIMARY KEY REFERENCES policy(id) ON DELETE CASCADE,
	image bytea NOT NULL CHECK (octet_length(image) BETWEEN 1 AND 2000000),
	alt text NOT NULL,
	credit text,
	credit_url text,
	checksum text NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$')
);

-- Down Migration
DROP TABLE policy_cover;
