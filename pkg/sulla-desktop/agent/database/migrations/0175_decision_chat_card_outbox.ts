// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * One chat-card outbox entry per human decision. DecisionService writes the
 * human_decisions row and this entry in the same statement, so a Decide row
 * never exists without the chat card that shows it. Delivery is idempotent
 * and replayed until the card reaches its chat thread.
 */
export const up = `
  CREATE TABLE IF NOT EXISTS decision_chat_cards (
    decision_id TEXT PRIMARY KEY REFERENCES human_decisions(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('tool_question', 'tool_approval')),
    card JSONB NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS decision_chat_cards_undelivered ON decision_chat_cards(thread_id, created_at) WHERE delivered_at IS NULL;
`;

export const down = `
  DROP TABLE IF EXISTS decision_chat_cards;
`;
