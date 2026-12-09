// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  CREATE TABLE IF NOT EXISTS agent_transcript_messages (
    id            BIGSERIAL PRIMARY KEY,
    thread_id     TEXT NOT NULL,
    file_identity TEXT NOT NULL,
    source_offset BIGINT NOT NULL,
    line_sha256   TEXT NOT NULL,
    event_at      TIMESTAMPTZ,
    event_type    TEXT,
    role          TEXT,
    job_id        TEXT,
    task_index    INTEGER,
    agent_id      TEXT,
    model         TEXT,
    provider      TEXT,
    raw_event     JSONB,
    raw_line      TEXT NOT NULL,
    raw_event_error TEXT,
    ingested_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (thread_id, file_identity, source_offset)
  );

  CREATE INDEX IF NOT EXISTS idx_agent_transcript_thread_id
    ON agent_transcript_messages (thread_id, id);
  CREATE INDEX IF NOT EXISTS idx_agent_transcript_job_task_id
    ON agent_transcript_messages (job_id, task_index, id);
  CREATE INDEX IF NOT EXISTS idx_agent_transcript_event_at
    ON agent_transcript_messages (event_at);

  COMMENT ON COLUMN agent_transcript_messages.raw_line IS
    'Base64-encoded original UTF-8 JSONL line bytes (without LF); for wallet-filtered rows, contains only the safe filtered event representation.';

  CREATE TABLE IF NOT EXISTS agent_transcript_cursors (
    thread_id      TEXT PRIMARY KEY,
    log_file       TEXT NOT NULL,
    file_identity  TEXT NOT NULL,
    byte_offset    BIGINT NOT NULL DEFAULT 0,
    skipped_wallet BIGINT NOT NULL DEFAULT 0,
    wallet_call_ids TEXT[] NOT NULL DEFAULT '{}',
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error     TEXT
  );
`;

export const down = `
  DROP TABLE IF EXISTS agent_transcript_cursors;
  DROP TABLE IF EXISTS agent_transcript_messages;
`;
