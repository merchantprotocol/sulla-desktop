// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

/**
 * Gives back the real send time to chat rows a reopened chat re-stamped.
 *
 * A chat that remounted (after it fell asleep, or after a restart) re-projected
 * the human's messages and question/approval cards from the backend with the
 * reopen time, and its next save wrote that time into the stored payload. The
 * row's `created_at` column is set once, at the first save, from the original
 * payload time, so it still holds when the row really happened.
 *
 * One-time repair: rows whose payload time is more than a minute after the
 * column (or missing) take the column time. Rows of remote-bound threads
 * already track the column on every save, so they never match.
 */
export const up = async(client: PoolClient): Promise<void> => {
  await client.query(`
    UPDATE conversation_messages
       SET payload = jsonb_set(payload, '{createdAt}', to_jsonb(FLOOR(EXTRACT(EPOCH FROM created_at) * 1000)::bigint))
     WHERE deleted_at IS NULL
       AND payload IS NOT NULL
       AND jsonb_typeof(payload) = 'object'
       AND CASE
         WHEN COALESCE(jsonb_typeof(payload->'createdAt'), 'null') <> 'number' THEN true
         WHEN payload->>'kind' IN ('user', 'tool_question', 'tool_approval')
           THEN (payload->>'createdAt')::numeric > EXTRACT(EPOCH FROM created_at) * 1000 + 60000
         ELSE false
       END;
  `);
};

// The stamped reopen times carried no information worth restoring.
export const down = '';
