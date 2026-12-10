// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  ALTER TABLE agent_task_waits ADD COLUMN IF NOT EXISTS claimed_until TIMESTAMPTZ(3);
  UPDATE agent_task_waits SET claimed_until=now() WHERE state='claimed' AND claimed_until IS NULL;
  CREATE INDEX IF NOT EXISTS idx_agent_task_waits_claimed_until
    ON agent_task_waits (claimed_until) WHERE state='claimed';
`;

export const down = `
  DROP INDEX IF EXISTS idx_agent_task_waits_claimed_until;
  ALTER TABLE agent_task_waits DROP COLUMN IF EXISTS claimed_until;
`;
