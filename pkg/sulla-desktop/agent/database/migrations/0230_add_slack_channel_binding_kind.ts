// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
export const up = `
  ALTER TABLE conversation_bindings DROP CONSTRAINT IF EXISTS conversation_bindings_kind_check;
  ALTER TABLE conversation_bindings ADD CONSTRAINT conversation_bindings_kind_check
    CHECK (kind IN ('thread_reply','dm_person','inbox','channel'));
  CREATE UNIQUE INDEX IF NOT EXISTS conversation_bindings_channel_unique
    ON conversation_bindings(channel_type,workspace_id,conversation_id) WHERE kind='channel';
`;

export const down = `
  DROP INDEX IF EXISTS conversation_bindings_channel_unique;
  ALTER TABLE conversation_bindings DROP CONSTRAINT IF EXISTS conversation_bindings_kind_check;
  ALTER TABLE conversation_bindings ADD CONSTRAINT conversation_bindings_kind_check
    CHECK (kind IN ('thread_reply','dm_person','inbox'));
`;
