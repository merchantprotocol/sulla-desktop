// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Add searchable tags to conversation headers, messages, and transcript/tool-call rows. */
export const up = `
  ALTER TABLE conversation_history
    ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
  ALTER TABLE conversation_messages
    ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
  ALTER TABLE agent_transcript_messages
    ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';

  CREATE INDEX IF NOT EXISTS idx_conv_history_tags
    ON conversation_history USING GIN(tags);
  CREATE INDEX IF NOT EXISTS idx_conv_messages_tags
    ON conversation_messages USING GIN(tags);
  CREATE INDEX IF NOT EXISTS idx_agent_transcript_messages_tags
    ON agent_transcript_messages USING GIN(tags);
`;

export const down = `
  DROP INDEX IF EXISTS idx_agent_transcript_messages_tags;
  DROP INDEX IF EXISTS idx_conv_messages_tags;
  DROP INDEX IF EXISTS idx_conv_history_tags;
  ALTER TABLE agent_transcript_messages DROP COLUMN IF EXISTS tags;
  ALTER TABLE conversation_messages DROP COLUMN IF EXISTS tags;
  ALTER TABLE conversation_history DROP COLUMN IF EXISTS tags;
`;
