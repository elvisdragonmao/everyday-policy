-- Up Migration
CREATE TABLE app_admin_session (
	token_hash text PRIMARY KEY,
	expires_at timestamptz NOT NULL
);

-- Down Migration
DROP TABLE app_admin_session;
