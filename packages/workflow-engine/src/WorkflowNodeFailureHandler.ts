// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FailureMessageSanitizer } from './FailureMessageSanitizer.js';
import { ToolCallFailureClassifier } from './ToolCallFailureClassifier.js';
import type { WorkflowPlaybookState } from './types.js';
import { completeSubAgent, failWorkflow, type PlaybookStepResult } from './WorkflowPlaybook.js';

/**
 * Applies a tool-call / function node's failure policy (PLAN must-fix 3).
 *
 * Runtimes call `handle(...)` when an `execute_tool_call` or `execute_function`
 * step failed (threw, or returned a result the ToolCallFailureClassifier flags):
 * - node config `continueOnError: true` → the sanitized failure text becomes the
 *   node's output, marked `failed: true`, and the run continues;
 * - otherwise → the run fails (`workflow_failed`) with the sanitized message.
 */
export class WorkflowNodeFailureHandler {
  constructor(
    private readonly classifier: ToolCallFailureClassifier = new ToolCallFailureClassifier(),
    private readonly sanitizer: FailureMessageSanitizer = new FailureMessageSanitizer(500),
  ) {}

  /** True when the node's config sets `continueOnError: true`. */
  continuesOnError(playbook: WorkflowPlaybookState, nodeId: string): boolean {
    const node = playbook.definition.nodes.find(candidate => candidate.id === nodeId);

    return node?.data.config?.continueOnError === true;
  }

  /**
   * Sanitized failure text for a thrown error, a failure string, or a raw
   * tool/function result.
   */
  failureMessage(failure: unknown): string {
    if (failure instanceof Error) return this.sanitizer.sanitize(failure.message) || 'Unknown error';
    const classified = this.classifier.classify(failure);
    if (classified) return classified.message;

    return this.sanitizer.sanitize(failure) || 'Unknown error';
  }

  /** Continue (with a `failed: true` output) or fail the run, per the node's config. */
  handle(playbook: WorkflowPlaybookState, nodeId: string, failure: unknown, threadId?: string): PlaybookStepResult {
    const node = playbook.definition.nodes.find(candidate => candidate.id === nodeId);
    const label = node?.data.label || nodeId;
    const message = this.failureMessage(failure);

    if (this.continuesOnError(playbook, nodeId)) {
      return completeSubAgent(playbook, nodeId, `Failed: ${ message }`, threadId, { fromAgent: false, failed: true });
    }

    return failWorkflow({ ...playbook, pendingDecision: undefined }, `Node "${ label }" failed: ${ message }`);
  }
}
