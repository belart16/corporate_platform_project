CREATE TABLE contact_department_scope (
    user_id uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
    department_id uuid NOT NULL REFERENCES department(id) ON DELETE CASCADE,
    granted_by uuid NOT NULL REFERENCES app_user(id),
    granted_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, department_id)
);
