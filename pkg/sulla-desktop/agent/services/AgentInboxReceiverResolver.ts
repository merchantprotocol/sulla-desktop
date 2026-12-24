// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentInboxTarget } from './AgentInbox';
import type { AgentJob } from '../tools/agents/jobRegistry';
import { HeartbeatThreadIdentity } from './HeartbeatThreadIdentity';

export interface AgentInboxReceiverResolver { resolve(channel: string, targetId?: string, replyToThreadId?: string): Promise<AgentInboxTarget> }
export interface AgentInboxJobReader { activeJobs(): Promise<AgentJob[]> }
export interface AgentInboxCandidate { channel: string; threadId: string; label: string; jobId?: string; executing?: boolean; manager?: boolean }

export class NoAgentInboxTargetError extends Error {
  constructor(channel: string, targetId: string) { super(`No ${channel} instance matches "${targetId}". Use a thread ID or job ID from the live roster.`); this.name = 'NoAgentInboxTargetError'; }
}

export class AmbiguousAgentInboxTargetError extends Error {
  constructor(readonly channel: string, readonly candidates: AgentInboxCandidate[]) {
    super(`Ambiguous channel "${channel}". Address one instance explicitly: ${candidates.map(item => `${item.channel}#${item.threadId} (${item.label}${item.jobId ? `, job ${item.jobId}` : ''})`).join('; ')}`);
    this.name = 'AmbiguousAgentInboxTargetError';
  }
}

/** Resolves only unique channel matches; precise selectors never depend on recency. */
export class DurableAgentInboxReceiverResolver implements AgentInboxReceiverResolver {
  constructor(
    private readonly jobs: AgentInboxJobReader,
    private readonly activeThreads: (channel: string) => AgentInboxCandidate[],
    private readonly heartbeatThreadIdentity = new HeartbeatThreadIdentity(),
  ) {}

  async resolve(channel: string, targetId?: string, replyToThreadId?: string): Promise<AgentInboxTarget> {
    const candidates = this.activeThreads(channel).map(candidate => ({
      ...candidate,
      threadId: this.heartbeatThreadIdentity.canonicalizeChannelThreadId(channel, candidate.threadId),
    }));
    const jobs = await this.jobs.activeJobs();
    jobs.sort((left, right) => Number(left.createdAt) - Number(right.createdAt));
    for (const job of jobs) {
      for (const task of job.tasks) {
        if (task.agentId === channel && ['running', 'parked'].includes(task.status) && task.threadId) candidates.push({ channel, threadId: task.threadId, label: task.label, jobId: job.jobId });
      }
      const heartbeatParent = this.heartbeatThreadIdentity.isHeartbeatParent(job.parentAgentId, job.parentChannel, job.parentThreadId);
      if ((job.parentAgentId === channel || (this.heartbeatThreadIdentity.isHeartbeatChannel(channel) && heartbeatParent))
          && ['running', 'parked'].includes(job.status) && job.parentThreadId) {
        // A child can help us discover its manager's thread, but its jobId does not own that thread.
        const parentThreadId = this.heartbeatThreadIdentity.canonicalizeParentThreadId(job.parentAgentId, job.parentChannel, job.parentThreadId);
        candidates.push({ channel, threadId: parentThreadId ?? job.parentThreadId, label: `manager (${job.parentAgentId})`, manager: true });
      }
    }
    // Prefer job-bound records over cached graph copies of the same thread.
    const byThread = new Map<string, AgentInboxCandidate>();
    for (const candidate of candidates) {
      const previous = byThread.get(candidate.threadId);
      byThread.set(candidate.threadId, previous ? {
        ...previous,
        ...candidate,
        executing: previous.executing || candidate.executing,
        manager: previous.manager || candidate.manager,
      } : candidate);
    }
    const unique = [...byThread.values()];
    if (targetId) {
      const canonicalTargetId = this.heartbeatThreadIdentity.canonicalizeChannelThreadId(channel, targetId);
      const matches = unique.filter(candidate => candidate.threadId === canonicalTargetId || candidate.jobId === targetId);
      if (!matches.length) throw new NoAgentInboxTargetError(channel, targetId);
      if (matches.length > 1) throw new AmbiguousAgentInboxTargetError(channel, matches);
      const match = matches[0];
      return { channel, threadId: match.threadId, agentId: channel, jobId: match.jobId, label: match.label };
    }
    // A reply goes back to the exact instance that woke the sender when that thread belongs to this channel;
    // otherwise (the waker was a different channel) fall through to normal bare-name routing.
    const canonicalReplyToThreadId = replyToThreadId
      ? this.heartbeatThreadIdentity.canonicalizeChannelThreadId(channel, replyToThreadId)
      : undefined;
    const replyMatch = canonicalReplyToThreadId ? unique.find(candidate => candidate.threadId === canonicalReplyToThreadId) : undefined;
    if (replyMatch) return { channel, threadId: replyMatch.threadId, agentId: channel, jobId: replyMatch.jobId, label: replyMatch.label };
    // Heartbeat is a singleton: a bare <channel:heartbeat> always means the stable
    // thread, even when Heartbeat's own default workers (agentId 'heartbeat') are
    // live. Those task threads stay reachable through an explicit #threadId/#jobId.
    if (this.heartbeatThreadIdentity.isHeartbeatChannel(channel)) {
      const singleton = unique.find(candidate => candidate.threadId === HeartbeatThreadIdentity.THREAD_ID);
      return { channel, threadId: HeartbeatThreadIdentity.THREAD_ID, agentId: channel, label: singleton?.label || 'Heartbeat' };
    }
    const bound = unique.filter(candidate => candidate.jobId || candidate.manager);
    const executing = unique.filter(candidate => candidate.executing);
    const ambiguous = bound.length > 1 ? bound : executing.length > 1 ? executing : [];
    if (ambiguous.length > 1) throw new AmbiguousAgentInboxTargetError(channel, ambiguous);
    const preferred = bound.length ? bound : executing;
    if (preferred.length === 1) return { channel, threadId: preferred[0].threadId, agentId: channel, jobId: preferred[0].jobId, label: preferred[0].label };
    if (!bound.length && !executing.length && unique.length > 0) {
      const latest = unique[unique.length - 1];
      return { channel, threadId: latest.threadId, agentId: channel, jobId: latest.jobId, label: latest.label };
    }
    if (unique.length === 1) return { channel, threadId: unique[0].threadId, agentId: channel };
    return { channel, agentId: channel };
  }
}
