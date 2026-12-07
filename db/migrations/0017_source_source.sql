-- Up Migration

-- Document-to-document links, directed: source_id found related_source_id. pipeline relate --chapters
-- writes one top 10 per 國家施政計畫 ministry chapter here (found_by = 'similarity'), because a
-- plan's single policy_source top 10 is decided by its longest chapters (link-data-plan.md,
-- "Per-chapter linking"). A table and not a policy_source column: policy_source holds one row per
-- (policy, source), and two chapters of one plan can find the same document with different scores.
CREATE TABLE source_source (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_id         bigint NOT NULL REFERENCES source (id) ON DELETE CASCADE,
    related_source_id bigint NOT NULL REFERENCES source (id) ON DELETE CASCADE,
    found_by          found_by NOT NULL,
    score             real,
    UNIQUE (source_id, related_source_id),
    CHECK (source_id <> related_source_id)
);

-- "Which chapters link to this document": the reverse lookup for a document's page.
CREATE INDEX source_source_related_source_id ON source_source (related_source_id);

-- Down Migration

DROP TABLE IF EXISTS source_source;
