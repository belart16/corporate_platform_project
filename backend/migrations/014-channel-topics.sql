CREATE TABLE channel_topic_draft (
    channel_id bigint NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX channel_topic_draft_name ON channel_topic_draft (channel_id, lower(name));
