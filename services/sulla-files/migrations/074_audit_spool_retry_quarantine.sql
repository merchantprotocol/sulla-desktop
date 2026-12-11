-- SPDX-License-Identifier: GPL-2.0-or-later
-- Bound audit-spool retries and retain permanently failing events for operator review.
ALTER TABLE files_audit_spool
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS quarantine_reason TEXT;

ALTER TABLE files_audit_spool
  ADD CONSTRAINT files_audit_spool_status_check CHECK (status IN ('pending', 'quarantined')),
  ADD CONSTRAINT files_audit_spool_quarantine_state_check CHECK (
    (status = 'pending' AND quarantined_at IS NULL AND quarantine_reason IS NULL)
    OR (status = 'quarantined' AND quarantined_at IS NOT NULL AND quarantine_reason IS NOT NULL)
  );

CREATE INDEX IF NOT EXISTS files_audit_spool_pending_due_idx
  ON files_audit_spool(next_attempt_at, id)
  WHERE status = 'pending';
