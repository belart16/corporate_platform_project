CREATE TABLE department (
    id uuid PRIMARY KEY,
    name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 100)
);

CREATE UNIQUE INDEX department_name_key ON department (lower(name));
