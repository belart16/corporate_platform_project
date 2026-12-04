CREATE TABLE mailbox (
    group_id bigint PRIMARY KEY,
    address text NOT NULL UNIQUE CHECK (address IN ('info@example.test', 'marketing@example.test'))
);
CREATE TABLE mailbox_grant (
    user_id uuid REFERENCES app_user(id),
    group_id bigint REFERENCES mailbox(group_id),
    can_reply boolean NOT NULL DEFAULT false,
    PRIMARY KEY (user_id, group_id)
);
CREATE TABLE mail_article (
    id uuid PRIMARY KEY,
    group_id bigint NOT NULL REFERENCES mailbox(group_id),
    ticket_id bigint NOT NULL,
    article_id bigint NOT NULL UNIQUE
);
CREATE TABLE mail_event (
    delivery_id text PRIMARY KEY,
    ticket_id bigint NOT NULL,
    processed_at timestamptz,
    available_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mail_reply (
    id uuid PRIMARY KEY,
    actor_id uuid NOT NULL REFERENCES app_user(id),
    request_key uuid NOT NULL,
    source_id uuid NOT NULL REFERENCES mail_article(id),
    request_hash text NOT NULL,
    external_article_id bigint,
    UNIQUE (actor_id, request_key)
);
CREATE TABLE task (
    id uuid PRIMARY KEY,
    creator_id uuid NOT NULL REFERENCES app_user(id),
    assignee_id uuid NOT NULL REFERENCES app_user(id),
    source_id uuid NOT NULL REFERENCES mail_article(id),
    instruction text NOT NULL,
    due_at timestamptz NOT NULL,
    attachment_ids bigint[] NOT NULL,
    result text,
    result_at timestamptz,
    request_key uuid NOT NULL,
    request_hash text NOT NULL,
    UNIQUE (creator_id, request_key)
);
CREATE TABLE task_outbox (
    task_id uuid PRIMARY KEY REFERENCES task(id),
    delivered_at timestamptz
);
CREATE TABLE notification (
    task_id uuid PRIMARY KEY REFERENCES task(id),
    recipient_id uuid NOT NULL REFERENCES app_user(id),
    created_at timestamptz NOT NULL DEFAULT now()
);
