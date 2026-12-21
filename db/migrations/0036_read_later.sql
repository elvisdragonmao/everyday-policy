-- Up Migration
-- 稍後探索. An item is a page ("page-12", or a policy ID) or, until its page exists, a conversation turn ("chat-<conversation>-<turn>").
CREATE TABLE app_read_later (
	account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
	item_key text NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (account_id, item_key)
);

-- Down Migration
DROP TABLE app_read_later;
