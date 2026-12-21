-- Up Migration
-- Resolve completed and exact-match turns before merging the old lists.
LOCK TABLE app_read_later IN ACCESS EXCLUSIVE MODE;
WITH resolved AS (
 SELECT r.account_id, r.created_at,
    coalesce(t.turn->>'generatedPageId',
      CASE WHEN t.turn#>>'{result,state}'='results' THEN t.turn#>>'{result,policies,0,id}' END,
      r.item_key) AS policy_key
 FROM app_read_later r
 LEFT JOIN app_conversation c ON c.account_id=r.account_id AND c.id::text=substring(r.item_key FROM '^chat-([0-9a-f-]{36})-[0-9]{1,3}$')
 LEFT JOIN LATERAL (SELECT c.turns->(substring(r.item_key FROM '^chat-[0-9a-f-]{36}-([0-9]{1,3})$')::int) AS turn) t ON true
)
INSERT INTO app_follow(account_id,policy_key,created_at)
SELECT account_id,policy_key,min(created_at) FROM resolved GROUP BY account_id,policy_key
ON CONFLICT(account_id,policy_key) DO UPDATE SET created_at=least(app_follow.created_at,excluded.created_at);
DROP TABLE app_read_later;

-- Down Migration
-- Completed saves remain follows. Move unfinished turns back to the old list.
CREATE TABLE app_read_later (
 account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
 item_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(account_id,item_key)
);
WITH pending AS (DELETE FROM app_follow WHERE policy_key LIKE 'chat-%' RETURNING *)
INSERT INTO app_read_later(account_id,item_key,created_at) SELECT account_id,policy_key,created_at FROM pending;
