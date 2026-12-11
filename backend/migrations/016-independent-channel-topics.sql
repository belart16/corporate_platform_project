ALTER TABLE department_channel
    ADD COLUMN parent_id bigint REFERENCES department_channel(id),
    ADD COLUMN zulip_name text,
    ADD COLUMN independent_topics boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT department_channel_topic_shape CHECK (
        (parent_id IS NULL AND zulip_name IS NULL) OR
        (parent_id IS NOT NULL AND kind = 'group' AND avatar IS NULL AND zulip_name IS NOT NULL)
    ),
    ADD CONSTRAINT department_channel_parent_shape CHECK (NOT independent_topics OR kind = 'channel');

CREATE UNIQUE INDEX department_channel_topic_name ON department_channel (parent_id, lower(name)) WHERE parent_id IS NOT NULL;

CREATE TABLE channel_topic_direct_grant (
    topic_id bigint NOT NULL REFERENCES department_channel(id),
    user_id uuid NOT NULL REFERENCES app_user(id),
    PRIMARY KEY (topic_id, user_id)
);

CREATE INDEX channel_membership_change_by_room ON department_channel_membership_change (channel_id, id DESC);
