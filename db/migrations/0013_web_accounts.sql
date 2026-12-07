-- Up Migration
CREATE TABLE app_account (
	id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	email text NOT NULL UNIQUE,
	password_salt text NOT NULL,
	password_hash text NOT NULL,
	analysis_count int NOT NULL DEFAULT 0,
	voice_count int NOT NULL DEFAULT 0
);

CREATE TABLE app_session (
	token_hash text PRIMARY KEY,
	account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
	expires_at timestamptz NOT NULL
);
CREATE INDEX app_session_account ON app_session(account_id);

CREATE TABLE app_follow (
	account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
	policy_key text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (account_id, policy_key)
);

CREATE INDEX generated_page_latest ON generated_page(policy_id, generated_at DESC, id DESC);

-- Down Migration
DROP INDEX generated_page_latest;
DROP TABLE app_follow;
DROP TABLE app_session;
DROP TABLE app_account;
