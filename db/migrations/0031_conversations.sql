-- Up Migration
CREATE TABLE app_conversation (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
    parent_id uuid REFERENCES app_conversation(id) ON DELETE SET NULL,
    title text NOT NULL,
    turns jsonb NOT NULL CHECK (jsonb_typeof(turns) = 'array'),
    revision int NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_conversation_history ON app_conversation (account_id, updated_at DESC, id);

-- Down Migration
DROP TABLE app_conversation;
