ALTER TABLE mail_article ADD COLUMN message_id text;
CREATE UNIQUE INDEX mail_article_mailbox_message_id ON mail_article(group_id, message_id);
