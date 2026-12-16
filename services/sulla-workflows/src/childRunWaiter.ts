// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

export class ChildRunWaiter {
  constructor(
    private readonly fetcher: typeof fetch,
    private readonly managerUrl: string,
    private readonly runToken: string,
    private readonly wait: (milliseconds: number) => Promise<void>,
  ) {}

  async waitForChild(childExecutionId: string): Promise<unknown> {
    while (true) {
      const response = await this.fetcher(`${ this.managerUrl }/v1/runs/${ encodeURIComponent(childExecutionId) }`, {
        headers: { Authorization: `Bearer ${ this.runToken }` },
        redirect: 'error',
        signal:   AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Child run ${ childExecutionId } lookup failed (${ response.status })`);
      const run: any = await response.json();
      if (run.status === 'completed') {
        const state = run.playbook_state as WorkflowPlaybookState;
        const finalNodeId = state.completedNodeIds[state.completedNodeIds.length - 1];
        return state.nodeOutputs?.[finalNodeId]?.result ?? null;
      }
      if (run.status === 'failed') throw new Error(`Child run ${ childExecutionId } failed: ${ run.error ?? 'unknown error' }`);
      if (run.status === 'suspended' && run.wait_kind === 'user-input') throw new Error(`Child run ${ childExecutionId } requires user input`);
      if (run.status !== 'running' && run.status !== 'suspended' && run.status !== 'queued') throw new Error(`Child run ${ childExecutionId } ended ${ run.status }`);
      await this.wait(1_000);
    }
  }
}
