// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Store writer identity without inferring it for legacy transcript rows. */
export const up = `
  ALTER TABLE conversation_messages ADD COLUMN IF NOT EXISTS producer_id TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_messages_producer_id
    ON conversation_messages (conversation_id, producer_id)
    WHERE producer_id IS NOT NULL;
`;

export const down = `
  DROP INDEX IF EXISTS idx_conversation_messages_producer_id;
  ALTER TABLE conversation_messages DROP COLUMN IF EXISTS producer_id;
`;
