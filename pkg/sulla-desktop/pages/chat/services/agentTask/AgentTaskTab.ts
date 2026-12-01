// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message, NoticeMessage } from '../../models/Message';
import { asMessageId } from '../../types/chat';

import type { Ref } from 'vue';

import type { AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

import { AgentTaskComposerRouter, type AgentTaskComposerTarget } from './AgentTaskComposerRouter';
import { AgentTaskLiveState } from './AgentTaskLiveState';
import { AgentTaskStatusTracker } from './AgentTaskStatusTracker';
import { AgentTaskTabContext } from './AgentTaskTabContext';
import { AgentTaskTranscriptHydrator, type AgentTaskTranscriptTarget } from './AgentTaskTranscriptHydrator';
import { AgentTaskTranscriptSource, type AgentTaskInvoke } from './AgentTaskTranscriptSource';

export type AgentTaskTabTarget = AgentTaskTranscriptTarget & AgentTaskComposerTarget;

/**
 * One chat tab showing a sub-agent task: its history from the agent log, live events
 * without duplicates, and a composer that only ever steers the running task.
 * Inactive (every call a no-op) for any tab that is not a sub-agent task.
 */
export class AgentTaskTab {
  private hydrator: AgentTaskTranscriptHydrator | null = null;
  readonly composer: AgentTaskComposerRouter;

  constructor(
    readonly context: AgentTaskTabContext,
    private readonly target: AgentTaskTabTarget,
    private readonly invoke: AgentTaskInvoke,
    private readonly source = new AgentTaskTranscriptSource(invoke),
    private readonly status = new AgentTaskStatusTracker(source, task => context.publish(task)),
    private readonly liveState = new AgentTaskLiveState(context),
  ) {
    this.composer = new AgentTaskComposerRouter(context, target, invoke, message => this.hydrator?.remember(message));
  }

  get active(): boolean { return this.context.active }

  /** True while no send from this tab may take the normal chat path (a sub-agent task, or not known yet). */
  get ownsSends(): boolean { return this.context.ownsSends }

  /**
   * Acknowledges the opener (existing readiness handshake) and fills the tab from the log.
   * Read-only: never changes the job's status, never restarts or promotes it.
   * Returns null when there is no log to show (not a sub-agent task, or the log reader is
   * missing or failed); the caller then keeps the tab's saved-conversation hydration.
   * A failed read says so once and is not retried; steering does not depend on it.
   */
  async open(contractId?: string, threadId?: string): Promise<AgentTaskTranscriptHydrator | null> {
    await this.context.ready;
    const identity = this.context.identity.value;
    if (!identity) return null;
    // Archived (`thread:`) tabs have no spawn contract to acknowledge; they read only the log.
    if (contractId && threadId && !contractId.startsWith(AgentTaskTabContext.threadContractPrefix)) {
      await this.invoke('agent-tab:ready', { contractId, threadId }).catch(error =>
        console.warn('[AgentTaskTab] readiness acknowledgement failed:', error));
    }
    const hydrator = new AgentTaskTranscriptHydrator(this.target, { ...identity, ...(!identity.threadId && threadId ? { threadId } : {}) }, this.source);
    this.hydrator = hydrator;
    try {
      const page = await hydrator.hydrate();
      // The log's task header decides read-only and the finish line, and is followed while live.
      this.status.follow(hydrator.identity, page.task);
    } catch (error) {
      console.warn('[AgentTaskTab] agent log read failed:', error);
      this.hydrator = null;
      this.showProblem(AgentTaskTab.unreadableNotice);
      return null;
    }
    return hydrator;
  }

  /** The one line a tab shows when the agent log cannot be read (e.g. this build has no log reader). */
  static readonly unreadableNotice = 'The full agent log could not be read, so this tab shows the saved conversation.';

  /** Follows the task in the live agent-state snapshot, so a finish while the tab is open turns it read-only. */
  followState(snapshot: Readonly<Ref<AgentStateSnapshot>>): void {
    this.liveState.follow(snapshot);
  }

  /** Stops following the run; the tab is closing. */
  dispose(): void {
    this.status.dispose();
    this.liveState.dispose();
  }

  /** True when a live event repeats something the log already put on screen. */
  absorbLive(message: Message): boolean {
    return this.active && !!this.hydrator && this.hydrator.absorbLive(message);
  }

  private showProblem(text: string): void {
    if (this.target.messages.value.some(message => message.id === 'agent-task-read-error')) return;
    const notice: NoticeMessage = { id: asMessageId('agent-task-read-error'), kind: 'notice', text, createdAt: Date.now() };
    this.target.appendMessage(notice);
  }
}
