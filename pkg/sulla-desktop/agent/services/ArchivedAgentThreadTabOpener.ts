// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface AgentTabCommandPort { send(payload: Record<string, unknown>): boolean }

/** Opens a retained graph thread after its operational job row has expired. */
export class ArchivedAgentThreadTabOpener {
  constructor(private readonly command: AgentTabCommandPort) {}

  open(threadId: string, agentId: string, title: string): boolean {
    const safeThreadId = typeof threadId === 'string' ? threadId.trim() : '';
    const safeAgentId = typeof agentId === 'string' ? agentId.trim() : '';
    if (!safeThreadId || !safeAgentId) return false;
    return this.command.send({
      command:         'open-agent-chat-tab',
      threadId:        safeThreadId,
      agentId:         safeAgentId,
      agentName:       title || safeAgentId,
      title:           title || safeAgentId,
      parentThreadId:  '',
      parentAgentId:   '',
      parentAgentName: 'parent agent',
      contractId:      `thread:${ safeThreadId }`,
      depth:           1,
      focus:           true,
      readOnly:        true,
      finishNote:      null,
    });
  }
}
