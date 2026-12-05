// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ScheduledWorkflowRunDispatcherPorts {
  emitStarted(executionId: string, workflowId: string, workflowName: string): Promise<void>;
  releasePreDispatchClaim(executionId: string, error: unknown): Promise<void>;
  launch(executionId: string): Promise<string>;
}

/** Emits the durable start event before launch, releasing only failures known to precede side effects. */
export class ScheduledWorkflowRunDispatcher {
  constructor(private readonly ports: ScheduledWorkflowRunDispatcherPorts) {}

  async dispatch(executionId: string, workflowId: string, workflowName: string): Promise<{ executionId: string; runnerId: string }> {
    try {
      await this.ports.emitStarted(executionId, workflowId, workflowName);
    } catch (error) {
      await this.ports.releasePreDispatchClaim(executionId, error).catch(() => {});
      throw error;
    }

    return { executionId, runnerId: await this.ports.launch(executionId) };
  }
}
