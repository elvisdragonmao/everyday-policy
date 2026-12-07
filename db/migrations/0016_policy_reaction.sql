-- Up Migration
CREATE TABLE app_policy_reaction (
	account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
	policy_id bigint NOT NULL REFERENCES policy(id) ON DELETE CASCADE,
	reaction text NOT NULL CHECK (reaction IN ('care', 'indifferent')),
	PRIMARY KEY (account_id, policy_id)
);

-- Down Migration
DROP TABLE app_policy_reaction;
