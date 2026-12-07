-- Up Migration

-- Every link row records how it was found, so wrong links can be traced and removed.
CREATE TYPE found_by AS ENUM ('keyword', 'llm', 'manual');
CREATE TYPE policy_law_relation AS ENUM ('reference', 'related');

CREATE TABLE policy_law (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id bigint NOT NULL REFERENCES policy (id) ON DELETE CASCADE,
    law_id    bigint NOT NULL REFERENCES law (id) ON DELETE CASCADE,
    relation  policy_law_relation NOT NULL DEFAULT 'related',
    found_by  found_by NOT NULL,
    score     real,
    UNIQUE (policy_id, law_id, relation)
);

CREATE TABLE policy_policy (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id         bigint NOT NULL REFERENCES policy (id) ON DELETE CASCADE,
    related_policy_id bigint NOT NULL REFERENCES policy (id) ON DELETE CASCADE,
    found_by          found_by NOT NULL,
    score             real,
    UNIQUE (policy_id, related_policy_id),
    CHECK (policy_id <> related_policy_id)
);

CREATE TABLE policy_source (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id bigint NOT NULL REFERENCES policy (id) ON DELETE CASCADE,
    source_id bigint NOT NULL REFERENCES source (id) ON DELETE CASCADE,
    found_by  found_by NOT NULL,
    score     real,
    UNIQUE (policy_id, source_id)
);

CREATE TABLE source_law (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_id bigint NOT NULL REFERENCES source (id) ON DELETE CASCADE,
    law_id    bigint NOT NULL REFERENCES law (id) ON DELETE CASCADE,
    found_by  found_by NOT NULL,
    score     real,
    UNIQUE (source_id, law_id)
);

CREATE TABLE source_statistic (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_id    bigint NOT NULL REFERENCES source (id) ON DELETE CASCADE,
    statistic_id bigint NOT NULL REFERENCES statistic (id) ON DELETE CASCADE,
    found_by     found_by NOT NULL,
    score        real,
    UNIQUE (source_id, statistic_id)
);

CREATE TABLE policy_statistic (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id    bigint NOT NULL REFERENCES policy (id) ON DELETE CASCADE,
    statistic_id bigint NOT NULL REFERENCES statistic (id) ON DELETE CASCADE,
    found_by     found_by NOT NULL,
    score        real,
    UNIQUE (policy_id, statistic_id)
);

-- Down Migration

DROP TABLE IF EXISTS policy_statistic;
DROP TABLE IF EXISTS source_statistic;
DROP TABLE IF EXISTS source_law;
DROP TABLE IF EXISTS policy_source;
DROP TABLE IF EXISTS policy_policy;
DROP TABLE IF EXISTS policy_law;
DROP TYPE IF EXISTS policy_law_relation;
DROP TYPE IF EXISTS found_by;
