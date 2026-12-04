CREATE TABLE app_user (
    id uuid PRIMARY KEY,
    email text NOT NULL UNIQUE,
    password_hash text NOT NULL,
    display_name text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    technician boolean NOT NULL DEFAULT false
);
