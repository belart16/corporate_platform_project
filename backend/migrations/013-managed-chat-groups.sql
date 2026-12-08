ALTER TABLE department_channel
    ALTER COLUMN department_id DROP NOT NULL,
    ADD COLUMN kind text NOT NULL DEFAULT 'channel',
    ADD COLUMN avatar text,
    ADD COLUMN history_for_new_members boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT department_channel_kind_scope CHECK (
        (kind = 'channel' AND department_id IS NOT NULL) OR
        (kind = 'group' AND department_id IS NULL)
    ),
    ADD CONSTRAINT department_channel_avatar CHECK (
        avatar IN ('blue', 'teal', 'violet', 'amber', 'rose') OR
        (avatar LIKE 'data:image/jpeg;base64,%' AND char_length(avatar) <= 21871)
    );
