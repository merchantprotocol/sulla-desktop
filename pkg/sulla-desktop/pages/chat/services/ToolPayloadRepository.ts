// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import { AgentTaskTranscriptSource } from './agentTask/AgentTaskTranscriptSource';

export interface ToolPayloadReference {
  threadId: string;
  toolRunId: string;
  /** A step read from a sub-agent's log: its full (redacted) input and output come from that log. */
  agentTask?: { jobId?: string; taskIndex?: number; threadId?: string; entryId: string; hasMore?: boolean };
}

export class ToolPayloadRepository {
  constructor(
    private readonly ipc: Pick<typeof ipcRenderer, 'invoke'> = ipcRenderer,
    private readonly agentTasks = new AgentTaskTranscriptSource((channel, ...args) => (ipc.invoke as unknown as (...values: unknown[]) => Promise<unknown>)(channel, ...args)),
  ) {}

  async load(reference: ToolPayloadReference): Promise<unknown> {
    if (reference.agentTask) {
      const { jobId, taskIndex, threadId, entryId } = reference.agentTask;
      const payload = await this.agentTasks.payload({ ...(jobId ? { jobId } : {}), ...(Number.isInteger(taskIndex) ? { taskIndex } : {}), ...(threadId ? { threadId } : {}), entryId });
      return { args: payload.args, result: payload.result };
    }
    const response = await this.ipc.invoke('chat-messages:tool-payload', reference);
    if (!response?.success || response.data === undefined || response.data === null) {
      throw new Error(response?.error || 'The full tool result is not available in the conversation log.');
    }
    return response.data;
  }
}
