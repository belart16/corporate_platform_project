ALTER TABLE task ALTER COLUMN source_id DROP NOT NULL;
ALTER TABLE business_grant DROP CONSTRAINT business_grant_check1;
ALTER TABLE business_grant ADD CONSTRAINT business_grant_operation_scope CHECK (
    (operation IN ('mail_read', 'mail_reply', 'mail_assign') AND group_id IS NOT NULL
     AND department_id IS NULL AND source_id IS NULL AND cardinality(attachment_ids) = 0)
    OR (operation = 'department_tasks' AND department_id IS NOT NULL AND group_id IS NULL
        AND source_id IS NULL AND cardinality(attachment_ids) = 0)
    OR (operation = 'mail_material' AND group_id IS NOT NULL AND source_id IS NOT NULL AND department_id IS NULL)
    OR (operation = 'task_create' AND group_id IS NULL AND department_id IS NULL AND source_id IS NULL
        AND granted_by IS NOT NULL AND cardinality(attachment_ids) = 0)
);

CREATE TABLE task_instruction_file (
    id uuid PRIMARY KEY,
    task_id uuid NOT NULL REFERENCES task(id) ON DELETE CASCADE,
    position smallint NOT NULL CHECK (position BETWEEN 0 AND 4),
    filename text NOT NULL,
    size integer NOT NULL CHECK (size BETWEEN 0 AND 104857600),
    UNIQUE (task_id, position)
);

CREATE TABLE task_instruction_file_chunk (
    file_id uuid NOT NULL REFERENCES task_instruction_file(id) ON DELETE CASCADE,
    byte_offset integer NOT NULL CHECK (byte_offset >= 0),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 1048576),
    PRIMARY KEY (file_id, byte_offset)
);
