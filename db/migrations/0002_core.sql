-- Up Migration

-- Exact copy of every fetched page, so parsers re-run without re-crawling and unchanged
-- pages are skipped by content_hash (leaves room for a future scheduler).
CREATE TABLE raw_document (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    url          text NOT NULL,
    source_name  text NOT NULL,
    fetched_at   timestamptz NOT NULL DEFAULT now(),
    content_hash text NOT NULL,
    mime         text,
    raw_json     jsonb,
    raw_text     text
);
CREATE INDEX raw_document_content_hash ON raw_document (content_hash);
CREATE UNIQUE INDEX raw_document_url_hash ON raw_document (url, content_hash);

-- One row per policy page. short_summary is what search matches; full_summary feeds the TL;DR.
CREATE TABLE policy (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name           text NOT NULL,
    agency         text,
    region         text NOT NULL,
    measure_type   text,
    plain_keywords text[] NOT NULL DEFAULT '{}',
    short_summary  text,
    full_summary   text,
    url            text
);

-- Central and local laws and orders.
CREATE TABLE law (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    moj_pcode    text UNIQUE,
    name         text NOT NULL,
    level        text,
    progress     text,
    summary      text,
    last_amended date
);

-- Lets a page quote the exact article instead of the whole law.
CREATE TABLE law_article (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    law_id     bigint NOT NULL REFERENCES law (id) ON DELETE CASCADE,
    article_no text NOT NULL,
    text       text NOT NULL,
    amended_on date,
    UNIQUE (law_id, article_no)
);

-- Any document we cite: reports, plans, news.
CREATE TABLE source (
    id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    raw_document_id bigint REFERENCES raw_document (id) ON DELETE SET NULL,
    is_official     boolean NOT NULL DEFAULT true,
    link            text,
    publisher       text,
    published_at    date,
    summary         text,
    -- the source's native id (公報 GazetteId, a bill number, ...), for citing and
    -- cross-source dedup (the plan matches on GazetteId / PCode first)
    external_id     text
);
CREATE INDEX source_external_id ON source (external_id);

-- One number with its unit, period and the sentence it came from.
CREATE TABLE statistic (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name      text NOT NULL,
    number    numeric,
    unit      text,
    period    text,
    region    text,
    source_id bigint REFERENCES source (id) ON DELETE SET NULL,
    quote     text
);

-- 提案, 預告, 三讀, 公布, 施行 as separate dated events, so 目前階段 is not one progress field.
-- An event may be anchored to a source alone (e.g. a 公報 notice) before law-linking fills in
-- its law_id/policy_id, so at least one of the three anchors must be present.
CREATE TABLE policy_event (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id bigint REFERENCES policy (id) ON DELETE CASCADE,
    law_id    bigint REFERENCES law (id) ON DELETE CASCADE,
    stage     text NOT NULL,
    date      date,
    source_id bigint REFERENCES source (id) ON DELETE SET NULL,
    CONSTRAINT policy_event_owner
        CHECK (policy_id IS NOT NULL OR law_id IS NOT NULL OR source_id IS NOT NULL)
);
CREATE INDEX policy_event_policy ON policy_event (policy_id);
CREATE INDEX policy_event_law ON policy_event (law_id);

-- Cache of the page Gemma wrote and the records it cited, keyed by input_hash.
CREATE TABLE generated_page (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    policy_id    bigint NOT NULL REFERENCES policy (id) ON DELETE CASCADE,
    content_json jsonb NOT NULL,
    cited_ids    jsonb NOT NULL DEFAULT '[]'::jsonb,
    model        text,
    input_hash   text NOT NULL,
    generated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX generated_page_input ON generated_page (policy_id, input_hash);

-- Down Migration

DROP TABLE IF EXISTS generated_page;
DROP TABLE IF EXISTS policy_event;
DROP TABLE IF EXISTS statistic;
DROP TABLE IF EXISTS source;
DROP TABLE IF EXISTS law_article;
DROP TABLE IF EXISTS law;
DROP TABLE IF EXISTS policy;
DROP TABLE IF EXISTS raw_document;
