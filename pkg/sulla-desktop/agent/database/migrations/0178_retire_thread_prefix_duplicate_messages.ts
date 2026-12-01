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
 * copy (highest seq) stays, since that is the prefix the tab still writes;
 * a later save of a retired id would revive it. Rows are soft-deleted and
 * every retired id is recorded so `down` restores exactly those rows.
 */
const recount = (source: string) => `
  UPDATE conversation_history h
  SET message_count = (SELECT COUNT(*)::int FROM conversation_messages m WHERE m.conversation_id = h.id AND m.deleted_at IS NULL)
  WHERE h.id IN (SELECT DISTINCT conversation_id FROM ${ source });
`;

export const up = `
  CREATE TABLE IF NOT EXISTS conversation_message_prefix_dupes_retired (
    message_id      TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    kept_id         TEXT NOT NULL,
    retired_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  WITH live AS (
    SELECT id, conversation_id, seq, payload, split_part(id, ':', 1) AS prefix, substr(id, strpos(id, ':') + 1) AS message_key
    FROM conversation_messages
    WHERE deleted_at IS NULL AND payload IS NOT NULL AND strpos(id, ':') > 0
  ), keeper AS (
    SELECT DISTINCT ON (conversation_id, message_key, payload) conversation_id, message_key, payload, id AS kept_id, prefix AS kept_prefix
    FROM live
    ORDER BY conversation_id, message_key, payload, seq DESC
  ), retired AS (
    INSERT INTO conversation_message_prefix_dupes_retired (message_id, conversation_id, kept_id)
    SELECT l.id, l.conversation_id, k.kept_id
    FROM live l
    JOIN keeper k ON k.conversation_id = l.conversation_id AND k.message_key = l.message_key AND k.payload = l.payload
    WHERE l.prefix <> k.kept_prefix
    ON CONFLICT (message_id) DO NOTHING
    RETURNING message_id
  )
  UPDATE conversation_messages m SET deleted_at = now(), updated_at = now()
  FROM retired r WHERE m.id = r.message_id;

  ${ recount('conversation_message_prefix_dupes_retired') }
`;

export const down = `
  UPDATE conversation_messages m SET deleted_at = NULL, updated_at = now()
  FROM conversation_message_prefix_dupes_retired r WHERE m.id = r.message_id;

  ${ recount('conversation_message_prefix_dupes_retired') }

  DROP TABLE IF EXISTS conversation_message_prefix_dupes_retired;
`;
