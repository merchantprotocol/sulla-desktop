// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// TabCaller.ts — Who is driving a browser tool call.
//
// A scheduled graph is identified by its TabOwner; any other agent by the
// thread it runs in (the same scope browser/tab already uses to derive tab
// ids). TabRegistry uses this identity to remember each caller's own tab, so
// a tool called without an assetId acts on that tab instead of whatever the
// human is looking at.

import { randomUUID } from 'node:crypto';

/** Stable execution identity used to choose an agent's convenient default tab. */
export interface TabOwner {
  kind:      'graph';
  sessionId: string;
}

export class TabCaller {
  readonly owner?: TabOwner;
  readonly rootThreadId: string;
  readonly executionThreadId: string;
  readonly agentId: string;
  readonly jobId?: string;
  readonly taskIndex?: number;
  readonly runId?: string;
  readonly channel: string;
  private readonly callId = randomUUID();

  constructor(readonly threadId: string, owner?: TabOwner, identity?: {
    rootThreadId?: string;
    executionThreadId?: string;
    agentId?: string;
    jobId?: string;
    taskIndex?: number;
    runId?: string;
    channel?: string;
  }) {
    if (owner) this.owner = { ...owner };
    this.rootThreadId = identity?.rootThreadId || threadId;
    this.executionThreadId = identity?.executionThreadId || threadId;
    this.agentId = identity?.agentId || 'agent';
    this.jobId = identity?.jobId;
    this.taskIndex = identity?.taskIndex;
    this.runId = identity?.runId;
    this.channel = identity?.channel || '';
  }

  /** Build the caller from a tool's graph state, plus its graph owner binding when it has one. */
  static fromToolState(state: { metadata?: Record<string, unknown> } | null | undefined, owner?: TabOwner): TabCaller {
    const metadata = state?.metadata ?? {};
    const thread = metadata.threadId ?? metadata.conversationId;
    const threadId = (typeof thread === 'string' || typeof thread === 'number') && String(thread).trim()
      ? String(thread).trim()
      : 'default';
    const contextualOwner = metadata.__browserTabOwner;
    const boundOwner = owner ?? (
      contextualOwner && typeof contextualOwner === 'object' &&
      (contextualOwner as TabOwner).kind === 'graph' &&
      typeof (contextualOwner as TabOwner).sessionId === 'string'
        ? contextualOwner as TabOwner
        : undefined
    );
    const workerTask = metadata.workerModelTask && typeof metadata.workerModelTask === 'object'
      ? metadata.workerModelTask as Record<string, unknown>
      : {};
    const jobId = metadata.delegatedJobId ?? metadata.jobId ?? workerTask.jobId;
    const rawTaskIndex = metadata.delegatedTaskIndex ?? metadata.taskIndex ?? workerTask.taskIndex;
    const taskIndex = Number.isInteger(rawTaskIndex) ? Number(rawTaskIndex) : undefined;
    const rootThread = metadata.rootThreadId ?? metadata.parentConversationId;
    const asString = (value: unknown): string | undefined =>
      typeof value === 'string' || typeof value === 'number' ? String(value).trim() || undefined : undefined;
    return new TabCaller(threadId, boundOwner, {
      rootThreadId: asString(rootThread) || threadId,
      executionThreadId: asString(metadata.executionThreadId) || threadId,
      agentId: asString(metadata.agentId) || asString(metadata.wsChannel) || 'agent',
      jobId: asString(jobId),
      taskIndex,
      runId: asString(metadata.runId),
      channel: asString(metadata.wsChannel) || '',
    });
  }

  /** Anonymous callers share a browser identity only across calls with the same run ID. */
  get anonymous(): boolean {
    return !this.owner && this.threadId === 'default';
  }

  /** Stable identity: the graph owner when bound, otherwise the thread. */
  get key(): string {
    if (this.owner) return `${ this.owner.kind }:${ this.owner.sessionId }`;
    if (this.anonymous) return this.runId ? `run:${ this.runId }` : `call:${ this.callId }`;
    return `thread:${ this.threadId }`;
  }
}
