CREATE TABLE chat_direct_cleared (
    user_id uuid NOT NULL REFERENCES app_user(id),
    conversation_key text NOT NULL,
    through_message_id bigint NOT NULL CHECK (through_message_id > 0),
    PRIMARY KEY (user_id, conversation_key)
);

ALTER TABLE department_channel_membership_change ADD COLUMN creation_notice text;
