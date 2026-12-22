-- Up Migration
-- Pictures attached to conversation turns. A turn keeps only the image ID; forks copy the turn, so images belong to the account.
CREATE TABLE app_conversation_image (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
	content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
	data bytea NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_conversation_image_account ON app_conversation_image (account_id);

-- Down Migration
DROP TABLE app_conversation_image;
