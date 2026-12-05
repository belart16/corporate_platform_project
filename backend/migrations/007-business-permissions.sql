ALTER TABLE app_user ADD COLUMN permission_director boolean NOT NULL DEFAULT false
    CHECK (NOT (permission_director AND technician));

ALTER TABLE task ADD COLUMN department_id uuid REFERENCES department(id);

CREATE TABLE business_grant (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_user(id),
    operation text NOT NULL,
    group_id bigint REFERENCES mailbox(group_id),
    department_id uuid REFERENCES department(id),
    source_id uuid REFERENCES mail_article(id),
    attachment_ids bigint[] NOT NULL DEFAULT '{}',
    granted_by uuid REFERENCES app_user(id),
    granted_at timestamptz NOT NULL DEFAULT now(),
    revoked_by uuid REFERENCES app_user(id),
    revoked_at timestamptz,
    CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
    CHECK (
        (operation IN ('mail_read', 'mail_reply', 'mail_assign') AND group_id IS NOT NULL
         AND department_id IS NULL AND source_id IS NULL AND cardinality(attachment_ids) = 0)
        OR (operation = 'department_tasks' AND department_id IS NOT NULL AND group_id IS NULL
         AND source_id IS NULL AND cardinality(attachment_ids) = 0)
        OR (operation = 'mail_material' AND group_id IS NOT NULL AND source_id IS NOT NULL AND department_id IS NULL)
    )
);

CREATE UNIQUE INDEX business_grant_active_key ON business_grant
    (user_id, operation, group_id, department_id, source_id, attachment_ids, granted_by) NULLS NOT DISTINCT
    WHERE revoked_at IS NULL;

INSERT INTO business_grant (user_id, group_id, operation)
SELECT user_id, group_id, operation FROM mailbox_grant
CROSS JOIN (VALUES ('mail_read'), ('mail_assign'), ('mail_reply')) AS operations(operation)
WHERE operation <> 'mail_reply' OR can_reply;

ALTER TABLE mailbox_grant RENAME TO mailbox_grant_e00;

CREATE VIEW mailbox_access AS
SELECT user_id, group_id,
    bool_or(operation = 'mail_read') AS can_read,
    bool_or(operation = 'mail_reply') AS can_reply,
    bool_or(operation = 'mail_assign') AS can_assign
FROM business_grant
WHERE revoked_at IS NULL AND operation IN ('mail_read', 'mail_reply', 'mail_assign')
GROUP BY user_id, group_id;

CREATE TABLE permission_delegation (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES app_user(id),
    operation text NOT NULL,
    department_id uuid NOT NULL REFERENCES department(id),
    group_id bigint REFERENCES mailbox(group_id),
    granted_by uuid NOT NULL REFERENCES app_user(id),
    granted_at timestamptz NOT NULL DEFAULT now(),
    revoked_by uuid REFERENCES app_user(id),
    revoked_at timestamptz,
    CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
    CHECK ((operation = 'department_tasks' AND group_id IS NULL) OR
           (operation IN ('mail_read', 'mail_reply', 'mail_assign', 'mail_material') AND group_id IS NOT NULL))
);

CREATE UNIQUE INDEX permission_delegation_active_key ON permission_delegation
    (user_id, operation, department_id, group_id) NULLS NOT DISTINCT WHERE revoked_at IS NULL;
