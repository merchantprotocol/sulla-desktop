// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * One-time cleanup of messages a restored chat tab saved twice.
 *
 * Until the restore fix, a tab whose browser-cache copy had been evicted got
 * a NEW chat thread id at relaunch and re-saved its recent history under it,
 * so the same message exists as `<oldThreadId>:<msg>` and `<newThreadId>:<msg>`
 * in one conversation. Only exact duplicates are retired: same conversation,
 * same message id, identical payload, different thread prefix. The newest
 * copy (highest seq) stays, since that is the prefix the tab still writes.
 *
 * Only conversations holding more than one thread prefix, and only message
 * ids that occur under more than one prefix there, are ever compared, so the
 * payload comparison never sorts the whole table.
 *
 * Rows are soft-deleted and every retired id is recorded with the row's
 * original updated_at, so `down` restores exactly those rows as they were.
 * Re-running `up` retires again any recorded row a later save revived, as
 * long as it is still an exact duplicate of a live kept copy in the same
 * conversation; an edited revival is no longer a duplicate and stays.
 */
const recount = (source: string) => `
  UPDATE conversation_history h
  SET message_count = (SELECT COUNT(*)::int FROM conversation_messages m WHERE m.conversation_id = h.id AND m.deleted_at IS NULL)
  WHERE h.id IN (SELECT DISTINCT conversation_id FROM ${ source });
`;

export const up = `
  CREATE TABLE IF NOT EXISTS conversation_message_prefix_dupes_retired (
    message_id          TEXT PRIMARY KEY,
    conversation_id     TEXT NOT NULL,
    kept_id             TEXT NOT NULL,
    original_updated_at TIMESTAMPTZ,
    retired_at          TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE conversation_message_prefix_dupes_retired ADD COLUMN IF NOT EXISTS original_updated_at TIMESTAMPTZ;

  WITH revived AS (
    UPDATE conversation_message_prefix_dupes_retired r
    SET original_updated_at = m.updated_at, retired_at = now()
    FROM conversation_messages m, conversation_messages k
    WHERE m.id = r.message_id AND m.deleted_at IS NULL
      AND k.id = r.kept_id AND k.deleted_at IS NULL
      AND k.conversation_id = m.conversation_id AND k.payload = m.payload
    RETURNING r.message_id
  )
  UPDATE conversation_messages m SET deleted_at = now(), updated_at = now()
  FROM revived WHERE m.id = revived.message_id;

  WITH parsed AS (
    SELECT id, conversation_id, seq, payload, updated_at, split_part(id, ':', 1) AS prefix, substr(id, strpos(id, ':') + 1) AS message_key
    FROM conversation_messages
    WHERE deleted_at IS NULL AND payload IS NOT NULL AND strpos(id, ':') > 0
  ), multi_prefix AS (
    SELECT conversation_id FROM parsed GROUP BY conversation_id HAVING COUNT(DISTINCT prefix) > 1
  ), repeated AS (
    SELECT p.conversation_id, p.message_key
    FROM parsed p JOIN multi_prefix c ON c.conversation_id = p.conversation_id
    GROUP BY p.conversation_id, p.message_key HAVING COUNT(*) > 1
  ), live AS (
    SELECT p.* FROM parsed p JOIN repeated d ON d.conversation_id = p.conversation_id AND d.message_key = p.message_key
  ), keeper AS (
    SELECT DISTINCT ON (conversation_id, message_key, payload) conversation_id, message_key, payload, id AS kept_id, prefix AS kept_prefix
    FROM live
    ORDER BY conversation_id, message_key, payload, seq DESC
  ), retired AS (
    INSERT INTO conversation_message_prefix_dupes_retired (message_id, conversation_id, kept_id, original_updated_at)
    SELECT l.id, l.conversation_id, k.kept_id, l.updated_at
    FROM live l
    JOIN keeper k ON k.conversation_id = l.conversation_id AND k.message_key = l.message_key AND k.payload = l.payload
    WHERE l.prefix <> k.kept_prefix
    ON CONFLICT (message_id) DO UPDATE SET
      kept_id = EXCLUDED.kept_id, original_updated_at = EXCLUDED.original_updated_at, retired_at = now()
    RETURNING message_id
  )
  UPDATE conversation_messages m SET deleted_at = now(), updated_at = now()
  FROM retired r WHERE m.id = r.message_id;

  ${ recount('conversation_message_prefix_dupes_retired') }
`;

// Only rows still retired by this cleanup (deleted at its own retired_at) come back.
export const down = `
  UPDATE conversation_messages m SET deleted_at = NULL, updated_at = COALESCE(r.original_updated_at, now())
  FROM conversation_message_prefix_dupes_retired r WHERE m.id = r.message_id AND m.deleted_at = r.retired_at;

  ${ recount('conversation_message_prefix_dupes_retired') }

  DROP TABLE IF EXISTS conversation_message_prefix_dupes_retired;
`;
