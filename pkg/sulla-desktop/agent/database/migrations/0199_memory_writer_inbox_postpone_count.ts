// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Keeps no-material postpones out of the inbox failure budget.
 *
 * attempts counts claims and is what the writer's park-after-N-failures rule
 * reads. A thread postponed because its material was not readable yet is not
 * a failure, so postpone() now gives the claim's attempt back and counts the
 * postpone here instead. The writer derives its no-material backoff, and its
 * explicit abandon-after-N-postpones rule, from postpone_count. A new turn on
 * the thread (notify) restarts the count.
 *
 * Idempotent: ADD COLUMN IF NOT EXISTS; existing rows start at 0.
 */
export const up = `
  ALTER TABLE memory_writer_inbox ADD COLUMN IF NOT EXISTS postpone_count INTEGER NOT NULL DEFAULT 0;
`;

export const down = `ALTER TABLE memory_writer_inbox DROP COLUMN IF EXISTS postpone_count;`;
