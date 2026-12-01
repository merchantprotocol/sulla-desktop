// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  ALTER TABLE agent_inbox_messages DROP CONSTRAINT IF EXISTS agent_inbox_messages_kind_check;
  ALTER TABLE agent_inbox_messages ADD CONSTRAINT agent_inbox_messages_kind_check
    CHECK (kind IN ('human','parent','child','peer','contract','blocker','org','decision'));
`;

export const down = `
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM agent_inbox_messages WHERE kind='decision') THEN
      RAISE EXCEPTION 'Cannot remove decision inbox support while decision messages are present';
    END IF;
  END $$;
  ALTER TABLE agent_inbox_messages DROP CONSTRAINT IF EXISTS agent_inbox_messages_kind_check;
  ALTER TABLE agent_inbox_messages ADD CONSTRAINT agent_inbox_messages_kind_check
    CHECK (kind IN ('human','parent','child','peer','contract','blocker','org'));
`;
