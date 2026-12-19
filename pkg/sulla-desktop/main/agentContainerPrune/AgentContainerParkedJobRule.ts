// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerPruneEvidence } from './AgentContainerPruneTypes';

/**
 * The one rule for "this container's agent is parked or waiting to wake": its
 * task or its job is `parked` or `waiting`. Such containers are always kept,
 * by the eligibility policy and the lifecycle policy alike.
 */
export class AgentContainerParkedJobRule {
  private static readonly PARKED_STATUSES: ReadonlySet<string> = new Set(['parked', 'waiting']);

  isParked(evidence: AgentContainerPruneEvidence | undefined): boolean {
    if (evidence?.status !== 'found') return false;
    const parked = AgentContainerParkedJobRule.PARKED_STATUSES;

    return parked.has(evidence.taskStatus) || parked.has(evidence.jobStatus);
  }
}
