CREATE TABLE chat_send (
    user_id uuid NOT NULL REFERENCES app_user(id),
    request_key uuid NOT NULL,
    request_hash text NOT NULL,
    message_id bigint CHECK (message_id > 0),
    PRIMARY KEY (user_id, request_key)
);
