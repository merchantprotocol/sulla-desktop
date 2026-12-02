// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Index the live roster ordering and parent-thread traversal used by bounded job reads. */
export const up = `
  CREATE INDEX IF NOT EXISTS idx_agent_jobs_projection_active_created
    ON agent_jobs (created_at DESC, job_id DESC)
    WHERE status IN ('running', 'parked');
  CREATE INDEX IF NOT EXISTS idx_agent_jobs_parent_thread_all
    ON agent_jobs (parent_thread_id, created_at DESC)
    WHERE parent_thread_id IS NOT NULL;
`;

export const down = `
  DROP INDEX IF EXISTS idx_agent_jobs_parent_thread_all;
  DROP INDEX IF EXISTS idx_agent_jobs_projection_active_created;
`;
