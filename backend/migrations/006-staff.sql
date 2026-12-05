ALTER TABLE app_user
    ADD COLUMN department_id uuid REFERENCES department(id),
    ADD COLUMN staff_role text CHECK (staff_role IN ('employee', 'head'));

CREATE TABLE staff_chat_job (
    user_id uuid PRIMARY KEY REFERENCES app_user(id),
    attempted boolean NOT NULL DEFAULT false,
    failed boolean NOT NULL DEFAULT false,
    available_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO staff_chat_job (user_id)
SELECT user_id FROM zulip_identity WHERE revoke_pending;
