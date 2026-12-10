// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  DROP TRIGGER IF EXISTS sulla_pause_transcript_storage ON agent_transcript_messages;
  DROP FUNCTION IF EXISTS sulla_pause_transcript_storage();

  WITH ranked AS (
    SELECT id, row_number() OVER (PARTITION BY thread_id, line_sha256 ORDER BY id) AS duplicate_rank
    FROM agent_transcript_messages
  )
  DELETE FROM agent_transcript_messages messages
  USING ranked
  WHERE messages.id = ranked.id AND ranked.duplicate_rank > 1;

  DO $$
  DECLARE
    transcript_messages_table REGCLASS := to_regclass('agent_transcript_messages');
    old_constraint_name TEXT;
  BEGIN
    IF transcript_messages_table IS NOT NULL THEN
      FOR old_constraint_name IN
        SELECT constraint_row.conname
        FROM pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = transcript_messages_table
          AND constraint_row.contype = 'u'
          AND (
            SELECT array_agg(attribute.attname::text ORDER BY attribute.attname::text)
            FROM unnest(constraint_row.conkey) AS constraint_column(attnum)
            JOIN pg_attribute AS attribute
              ON attribute.attrelid = constraint_row.conrelid
             AND attribute.attnum = constraint_column.attnum
          ) = ARRAY['file_identity', 'source_offset', 'thread_id']
      LOOP
        EXECUTE format('ALTER TABLE agent_transcript_messages DROP CONSTRAINT %I', old_constraint_name);
      END LOOP;
    END IF;
  END $$;

  ALTER TABLE agent_transcript_messages ALTER COLUMN raw_line DROP NOT NULL;
  ALTER TABLE agent_transcript_messages
    ADD COLUMN IF NOT EXISTS storage_bytes BIGINT NOT NULL DEFAULT 0;

  UPDATE agent_transcript_messages
  SET storage_bytes = GREATEST(
    1,
    COALESCE(octet_length(raw_event::text), 0)
      + COALESCE(octet_length(raw_line), 0)
      + COALESCE(pg_column_size(thread_id), 0)
      + COALESCE(pg_column_size(file_identity), 0)
      + COALESCE(pg_column_size(line_sha256), 0)
      + 2048
  )
  WHERE storage_bytes = 0;

  CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_transcript_thread_line_sha256
    ON agent_transcript_messages (thread_id, line_sha256);
  CREATE INDEX IF NOT EXISTS idx_agent_transcript_ingested_at_id
    ON agent_transcript_messages (ingested_at, id);

  CREATE TABLE IF NOT EXISTS agent_transcript_storage_state (
    singleton_id SMALLINT PRIMARY KEY CHECK (singleton_id = 1),
    live_bytes BIGINT NOT NULL DEFAULT 0,
    live_rows BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  INSERT INTO agent_transcript_storage_state (singleton_id, live_bytes, live_rows, updated_at)
  SELECT 1, COALESCE(sum(storage_bytes), 0), count(*), now() FROM agent_transcript_messages
  ON CONFLICT (singleton_id) DO UPDATE SET
    live_bytes = EXCLUDED.live_bytes,
    live_rows = EXCLUDED.live_rows,
    updated_at = now();

  COMMENT ON COLUMN agent_transcript_messages.raw_line IS
    'Capped base64 source bytes for malformed JSONL lines only; parsed events are stored once in raw_event.';
  COMMENT ON COLUMN agent_transcript_messages.storage_bytes IS
    'Conservative live-storage estimate used by bounded transcript retention.';
`;

export const down = `
  DROP INDEX IF EXISTS idx_agent_transcript_thread_line_sha256;

  WITH ranked AS (
    SELECT id, row_number() OVER (
      PARTITION BY thread_id, file_identity, source_offset ORDER BY id DESC
    ) AS duplicate_rank
    FROM agent_transcript_messages
  )
  DELETE FROM agent_transcript_messages messages
  USING ranked
  WHERE messages.id = ranked.id AND ranked.duplicate_rank > 1;

  UPDATE agent_transcript_messages
  SET raw_line = encode(convert_to(COALESCE(raw_event::text, 'null'), 'UTF8'), 'base64')
  WHERE raw_line IS NULL;
  ALTER TABLE agent_transcript_messages ALTER COLUMN raw_line SET NOT NULL;
  ALTER TABLE agent_transcript_messages
    ADD CONSTRAINT agent_transcript_thread_file_offset_uq
    UNIQUE (thread_id, file_identity, source_offset);

  DROP INDEX IF EXISTS idx_agent_transcript_ingested_at_id;
  ALTER TABLE agent_transcript_messages DROP COLUMN IF EXISTS storage_bytes;
  DROP TABLE IF EXISTS agent_transcript_storage_state;
`;
