// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Migration 0177 — soft-delete chat messages saved twice under two chat thread ids.
 *
 * Row ids are `${chatThreadId}:${message.id}`. A restored tab that minted a new
 * chat thread id saved its hydrated tail again under the new prefix, so one UI
 * message got two live rows in the same conversation and showed twice.
 *
 * For every (conversation_id, payload->>'id') with more than one live row keyed
 * exactly `<prefix>:<message id>`, the earliest row (lowest seq) stays and later
 * copies get deleted_at. Rows with a `~index` suffix (a repeated id inside one
 * save) are left alone. No row is hard-deleted. Idempotent: a second run finds
 * no live duplicates.
 */
export const up = `
  WITH ranked AS (
    SELECT id, conversation_id,
           ROW_NUMBER() OVER (PARTITION BY conversation_id, payload->>'id' ORDER BY seq) AS copy
    FROM conversation_messages
    WHERE deleted_at IS NULL
      AND payload IS NOT NULL
      AND COALESCE(payload->>'id', '') <> ''
      AND RIGHT(id, LENGTH(payload->>'id') + 1) = ':' || (payload->>'id')
  ),
  retired AS (
    UPDATE conversation_messages m
    SET deleted_at = now(), updated_at = now()
    FROM ranked r
    WHERE m.id = r.id AND r.copy > 1
    RETURNING m.conversation_id
  )
  UPDATE conversation_history h
  SET message_count = (
    SELECT COUNT(*)::int FROM conversation_messages c
    WHERE c.conversation_id = h.id AND c.deleted_at IS NULL
  ) - (SELECT COUNT(*)::int FROM retired r WHERE r.conversation_id = h.id)
  WHERE h.id IN (SELECT conversation_id FROM retired);
`;

// The retired copies are exact duplicates; restoring them would bring the double replies back.
export const down = '';
