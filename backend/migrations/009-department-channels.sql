ALTER TABLE permission_delegation DROP CONSTRAINT permission_delegation_check1;
ALTER TABLE permission_delegation ADD CONSTRAINT permission_delegation_scope_check
    CHECK ((operation IN ('department_tasks', 'department_channels') AND group_id IS NULL) OR
           (operation IN ('mail_read', 'mail_reply', 'mail_assign', 'mail_material') AND group_id IS NOT NULL));

ALTER TABLE app_user ADD CONSTRAINT app_user_channel_steward_reserved
    CHECK (lower(email) <> 'channel-steward@example.test');

CREATE TABLE department_channel (
    id bigint PRIMARY KEY,
    department_id uuid NOT NULL REFERENCES department(id),
    name text NOT NULL,
    created_by uuid NOT NULL REFERENCES app_user(id)
);

CREATE TABLE department_channel_membership_change (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel_id bigint NOT NULL REFERENCES department_channel(id),
    user_id uuid NOT NULL REFERENCES app_user(id),
    changed_by uuid NOT NULL REFERENCES app_user(id),
    subscribed boolean NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now()
);
