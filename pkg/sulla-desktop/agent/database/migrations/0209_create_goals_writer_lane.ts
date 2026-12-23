// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Dedicated goals-writer queue and per-conversation bookmark; does not widen domain-memory constraints. */
export const up = `
  CREATE TABLE IF NOT EXISTS goals_writer_inbox (
    conversation_id       TEXT PRIMARY KEY REFERENCES conversation_history(id) ON DELETE CASCADE,
    first_notified_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_notified_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    notify_count          INTEGER NOT NULL DEFAULT 1,
    notify_generation     BIGINT NOT NULL DEFAULT 1,
    claimed_batch_id      TEXT,
    claimed_by            TEXT,
    claimed_at            TIMESTAMPTZ,
    claimed_generation    BIGINT,
    not_before            TIMESTAMPTZ,
    attempts              INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_goals_writer_inbox_pending
    ON goals_writer_inbox (last_notified_at, first_notified_at)
    WHERE claimed_batch_id IS NULL;
  CREATE INDEX IF NOT EXISTS idx_goals_writer_inbox_claimed
    ON goals_writer_inbox (claimed_at)
    WHERE claimed_batch_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS goals_writer_bookmarks (
    conversation_id    TEXT PRIMARY KEY REFERENCES conversation_history(id) ON DELETE CASCADE,
    last_reviewed_seq  BIGINT NOT NULL DEFAULT 0,
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

export const down = `
  DROP TABLE IF EXISTS goals_writer_inbox;
  DROP TABLE IF EXISTS goals_writer_bookmarks;
`;
