-- Up Migration
CREATE TABLE app_question_reaction (
  account_id bigint NOT NULL REFERENCES app_account(id) ON DELETE CASCADE,
  page_id bigint NOT NULL REFERENCES question_page(id) ON DELETE CASCADE,
  reaction text NOT NULL CHECK (reaction IN ('care', 'indifferent')),
  PRIMARY KEY (account_id, page_id)
);

-- Down Migration
DROP TABLE app_question_reaction;
