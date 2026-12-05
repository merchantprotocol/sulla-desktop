// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobTask } from '../../tools/agents/jobRegistry';
import { LiveTaskStatusProjector } from './LiveTaskStatusProjector';

export interface UnresolvedBlockerInput {
  task: AgentJobTask;
  /** Latest check-in of the task, if any. Only its blockers matter; older blockers were superseded. */
  checkin: { createdAt: number; blockers?: string[] } | null;
  /** Latest time an orchestrator message was delivered to this task (the parent's answer). */
  answeredAt: number | null;
  startedAt: number;
  /** When present, the durable blocker decision is authoritative over check-in telemetry. */
  openDecision?: boolean;
}

/**
 * Routine blockers are visible from durable check-ins; legacy question cards
 * remain authoritative until settled and legacy blocked task state is retained.
 */
export class UnresolvedBlockerPolicy {
  constructor(private readonly liveness: LiveTaskStatusProjector = new LiveTaskStatusProjector()) {}

  /** Number of unresolved blockers this task currently holds (0 when resolved). */
  unresolvedCount(input: UnresolvedBlockerInput): number {
    if (input.openDecision === true) return 1;
    if (!this.liveness.isLive(input.task)) return 0;
    const reported = input.checkin?.blockers?.length ?? 0;
    if (reported > 0) {
      if ((input.answeredAt ?? 0) > input.checkin!.createdAt) return 0;
      return reported;
    }
    // A newer explicit check-in with no blockers supersedes routine status,
    // even when a historic blocker decision was already settled or absent.
    if (input.checkin) return 0;
    // Old task snapshots predate check-in telemetry; retain their blocked state.
    if (input.task.status !== 'blocked' || (input.answeredAt ?? 0) > input.startedAt) return 0;
    return 1;
  }
}
