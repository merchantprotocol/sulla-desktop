// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  ALTER TABLE agent_task_waits ADD COLUMN IF NOT EXISTS wait_id TEXT;
  ALTER TABLE agent_task_waits ALTER COLUMN wait_id SET DEFAULT md5(random()::text || clock_timestamp()::text);
  UPDATE agent_task_waits
     SET wait_id=md5(job_id || ':' || task_index::text || ':' || wake_at::text || ':' || created_at::text)
   WHERE wait_id IS NULL;
  ALTER TABLE agent_task_waits ALTER COLUMN wait_id SET NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS agent_task_waits_wait_id_idx ON agent_task_waits (wait_id);

  ALTER TABLE agent_task_waits DROP CONSTRAINT IF EXISTS agent_task_waits_state_check;
  UPDATE agent_task_waits SET state='consumed', claimed_until=NULL, updated_at=now()
   WHERE state='claimed' AND claimed_until IS NULL;
  ALTER TABLE agent_task_waits ADD CONSTRAINT agent_task_waits_state_check
    CHECK (state IN ('scheduled', 'claimed', 'cancelled', 'consumed'));
`;

export const down = `
  DROP INDEX IF EXISTS agent_task_waits_wait_id_idx;
  ALTER TABLE agent_task_waits DROP CONSTRAINT IF EXISTS agent_task_waits_state_check;
  UPDATE agent_task_waits SET state='cancelled' WHERE state='consumed';
  ALTER TABLE agent_task_waits ADD CONSTRAINT agent_task_waits_state_check
    CHECK (state IN ('scheduled', 'claimed', 'cancelled'));
  ALTER TABLE agent_task_waits DROP COLUMN IF EXISTS wait_id;
`;
