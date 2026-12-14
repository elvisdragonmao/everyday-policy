-- Up Migration
CREATE TABLE quiz_vote (
	question_id bigint NOT NULL REFERENCES quiz_question(id) ON DELETE CASCADE,
	voter_id uuid NOT NULL,
	option_id text NOT NULL CHECK (option_id IN ('A', 'B', 'C', 'D')),
	PRIMARY KEY (question_id, voter_id)
);

-- Down Migration
DROP TABLE quiz_vote;
