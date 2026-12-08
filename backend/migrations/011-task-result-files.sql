ALTER TABLE task ADD COLUMN result_hash text;

CREATE TABLE task_result_file (
    id uuid PRIMARY KEY,
    task_id uuid NOT NULL REFERENCES task(id) ON DELETE CASCADE,
    position smallint NOT NULL CHECK (position BETWEEN 0 AND 4),
    filename text NOT NULL,
    size integer NOT NULL CHECK (size BETWEEN 0 AND 104857600),
    UNIQUE (task_id, position)
);

CREATE TABLE task_result_file_chunk (
    file_id uuid NOT NULL REFERENCES task_result_file(id) ON DELETE CASCADE,
    byte_offset integer NOT NULL CHECK (byte_offset >= 0),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 1048576),
    PRIMARY KEY (file_id, byte_offset)
);
