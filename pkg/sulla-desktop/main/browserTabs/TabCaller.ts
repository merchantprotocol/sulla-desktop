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

import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import type { TabOwner } from './TabRegistry';
import { randomUUID } from 'node:crypto';

export class TabCaller {
  readonly owner?: TabOwner;
  private readonly callId = randomUUID();

  constructor(readonly threadId: string, owner?: TabOwner, readonly canTakeForeground = false) {
    if (owner) this.owner = { ...owner };
  }

  /** Build the caller from a tool's graph state, plus its graph owner binding when it has one. */
  static fromToolState(
    state: { metadata?: Record<string, unknown> } | null | undefined,
    owner?: TabOwner,
    execution?: ToolExecutionContext,
  ): TabCaller {
    const metadata = state?.metadata ?? {};
    const thread = execution?.thread_id ?? metadata.threadId ?? metadata.conversationId;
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
    // Desktop's chat dispatcher stamps desktopChatVisible on trusted graph state.
    // A relay can restore that state, but it must also carry the signed root
    // chat identity. Root containers have a job ID too: chat-<thread>, task 0.
    const matchesChatExecution = !execution || (
      execution.thread_id === metadata.threadId &&
      execution.job_id === `chat-${ threadId }` &&
      execution.task_index === 0 &&
      !execution.workflow_execution_id
    );
    const canTakeForeground = threadId !== 'default' && metadata.desktopChatVisible === true &&
      !boundOwner && !metadata.isSubAgent && !metadata.delegatedJobId &&
      !metadata.parentConversationId && !metadata.graphNativeBrowserController &&
      !metadata.activeWorkflow && !metadata.relayed && metadata.userVisibleBrowser !== false &&
      matchesChatExecution;
    return new TabCaller(threadId, boundOwner, canTakeForeground);
  }

  /** A sessionless caller gets a per-invocation key, never a cross-call identity. */
  get anonymous(): boolean {
    return !this.owner && this.threadId === 'default';
  }

  /** Stable identity: the graph owner when bound, otherwise the thread. */
  get key(): string {
    if (this.owner) return `${ this.owner.kind }:${ this.owner.sessionId }`;
    return this.anonymous ? `call:${ this.callId }` : `thread:${ this.threadId }`;
  }
}
