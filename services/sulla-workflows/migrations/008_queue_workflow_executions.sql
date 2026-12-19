-- SPDX-License-Identifier: GPL-2.0-or-later
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid='workflow_executions'::regclass
       AND conname='workflow_executions_status_check'
       AND pg_get_constraintdef(oid) LIKE '%queued%'
  ) THEN
    ALTER TABLE workflow_executions
      DROP CONSTRAINT IF EXISTS workflow_executions_status_check;

    ALTER TABLE workflow_executions
      ADD CONSTRAINT workflow_executions_status_check
      CHECK (status IN ('queued','running','suspended','completed','failed'));
  END IF;
END $$;
