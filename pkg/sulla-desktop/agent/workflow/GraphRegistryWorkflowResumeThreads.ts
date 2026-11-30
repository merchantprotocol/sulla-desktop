// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GraphRegistry } from '../services/GraphRegistry';
import type { WorkflowResumeThread, WorkflowResumeThreads } from './WorkflowDecisionResumer';

type RegistryLookup = Pick<typeof GraphRegistry, 'get'>;

/** Workflow conversations that are loaded in this process, looked up by thread id. */
export class GraphRegistryWorkflowResumeThreads implements WorkflowResumeThreads {
  constructor(private readonly registry: RegistryLookup = GraphRegistry) {}

  find(threadId: string): WorkflowResumeThread | undefined {
    const entry = this.registry.get(threadId);
    if (!entry) return undefined;
    const { graph, state } = entry;
    return {
      waitsOn: (executionId, decisionId) => graph.waitsOnWorkflowDecision(state, executionId, decisionId),
      resume:  (executionId, decisionId) => graph.resumeWorkflowFromDecision(state, executionId, decisionId),
    };
  }
}
