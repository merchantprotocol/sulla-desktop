// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';

export interface AgentTaskTabThreadReference {
  jobId?: string;
  taskIndex?: number;
  parentThreadId?: string | null;
  threadId?: string;
  agentId?: string;
  title?: string;
}

export interface AgentTaskTabThreadResolverPorts {
  findJobForThread(threadId: string): Promise<AgentJob | undefined>;
  getConversation(threadId: string): Promise<{
    id: string;
    thread_id?: string;
    type: string;
    title?: string;
    agent_id?: string;
    channel_id?: string;
  } | null>;
}

/** Resolves a history thread to a durable task or a retained graph log after job pruning. */
export class AgentTaskTabThreadResolver {
  constructor(private readonly ports: AgentTaskTabThreadResolverPorts) {}

  async resolve(threadId: string): Promise<AgentTaskTabThreadReference | null> {
    const safeThreadId = typeof threadId === 'string' ? threadId.trim() : '';
    if (!safeThreadId || safeThreadId.length > 512) return null;

    const job = await this.ports.findJobForThread(safeThreadId);
    const taskIndex = job?.tasks.findIndex(task => task.threadId === safeThreadId) ?? -1;
    if (job && taskIndex >= 0) return { jobId: job.jobId, taskIndex, parentThreadId: job.parentThreadId ?? null };

    const conversation = await this.ports.getConversation(safeThreadId);
    const agentId = conversation?.agent_id || conversation?.channel_id;
    if (!conversation || conversation.type !== 'graph' || !agentId
      || (conversation.thread_id || conversation.id) !== safeThreadId) return null;
    return { threadId: safeThreadId, agentId, title: conversation.title || agentId };
  }
}
