// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskPayloadRequest, AgentTaskTranscriptPage, AgentTaskTranscriptRequest } from './AgentTaskTranscriptTypes';

export type AgentTaskInvoke = (channel: string, ...args: unknown[]) => Promise<unknown>;

/** Read-only IPC access to a sub-agent's logged conversation. Never changes the job. */
export class AgentTaskTranscriptSource {
  static readonly pageLimit = 200;

  constructor(private readonly invoke: AgentTaskInvoke) {}

  async page(request: AgentTaskTranscriptRequest): Promise<AgentTaskTranscriptPage> {
    const response = this.unwrap(await this.invoke('agents:task-transcript', { limit: AgentTaskTranscriptSource.pageLimit, ...request }));
    if (!response || typeof response !== 'object' || !Array.isArray((response as AgentTaskTranscriptPage).entries)) {
      throw new Error('The agent conversation could not be read.');
    }
    const page = response as AgentTaskTranscriptPage;
    return { ...page, notices: Array.isArray(page.notices) ? page.notices : [], olderCursor: page.olderCursor ?? null };
  }

  async payload(request: AgentTaskPayloadRequest): Promise<{ args: string; result: string }> {
    const response = this.unwrap(await this.invoke('agents:task-transcript-payload', request)) as { args?: unknown; result?: unknown } | null;
    if (!response || typeof response !== 'object' || (typeof response.args !== 'string' && typeof response.result !== 'string')) {
      throw new Error('The full step input and output are not available in the agent log.');
    }
    return { args: typeof response.args === 'string' ? response.args : '', result: typeof response.result === 'string' ? response.result : '' };
  }

  /** Accepts the bare contract value or the `{ success, data, error }` envelope other chat IPC uses. */
  private unwrap(response: unknown): unknown {
    if (response && typeof response === 'object' && 'success' in response) {
      const envelope = response as { success?: boolean; data?: unknown; error?: string };
      if (!envelope.success) throw new Error(envelope.error || 'The agent conversation could not be read.');
      return envelope.data;
    }
    return response;
  }
}
