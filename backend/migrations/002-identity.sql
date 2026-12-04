CREATE TABLE app_session (
    token_hash text PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES app_user(id),
    expires_at timestamptz NOT NULL
);
CREATE INDEX app_session_user ON app_session(user_id);

CREATE TABLE zulip_identity (
    user_id uuid PRIMARY KEY REFERENCES app_user(id),
    external_id bigint NOT NULL UNIQUE,
    email text NOT NULL UNIQUE,
    credential text NOT NULL,
    revoke_pending boolean NOT NULL DEFAULT false
);
