// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `
  -- Keep the decision identity and receipt even when operational job history is pruned.
  CREATE TABLE IF NOT EXISTS agent_job_decision_mail (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    task_index INTEGER NOT NULL CHECK (task_index >= 0),
    thread_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    message TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    claim_id UUID,
    claimed_at TIMESTAMPTZ,
    consumed_at TIMESTAMPTZ,
    CHECK ((claim_id IS NULL) = (claimed_at IS NULL)),
    CHECK (consumed_at IS NULL OR claim_id IS NULL)
  );

  CREATE INDEX IF NOT EXISTS idx_agent_job_decision_mail_pending
    ON agent_job_decision_mail (job_id, task_index, thread_id, generation, created_at, id)
    WHERE consumed_at IS NULL AND claim_id IS NULL;
`;

export const down = `DROP TABLE IF EXISTS agent_job_decision_mail;`;
