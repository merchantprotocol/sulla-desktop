// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { JobLivenessProbe } from './SharedWorkspaceTypes';

/**
 * Reports every job as alive, so a writer lease is never taken over from a
 * job that might still be running. Safe (it can only make a second writer
 * wait or attach read-only), and enough for the reset and branch-test tools,
 * which take no writer lease.
 *
 * TODO(shared-workspaces S2, launcher wiring): back this with the agent job
 * registry (a job is alive while its task is queued, running or parked) once
 * the launcher attaches writers, so leases of finished jobs become stale.
 */
export class ConservativeJobLiveness implements JobLivenessProbe {
  async isJobAlive(): Promise<boolean> {
    return true;
  }
}
