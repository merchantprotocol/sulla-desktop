// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message, NoticeMessage, UserMessage } from '../../models/Message';
import { asMessageId } from '../../types/chat';

import type { AgentTaskTabContext } from './AgentTaskTabContext';
import type { AgentTaskInvoke } from './AgentTaskTranscriptSource';

export interface AgentTaskComposerTarget {
  appendMessage(message: Message): void;
  persistThread(): void;
}

export type AgentTaskSteerResult = { ok: true } | { ok: false; error: string };

/**
 * Everything typed in a sub-agent's tab steers that agent's current run through the
 * existing `agents:message-job` IPC: idle send and send-while-running alike. It never
 * starts a new run, never queues for a later run and never touches a read-only tab.
 */
export class AgentTaskComposerRouter {
  private sequence = 0;
  /** The "still loading" notice on screen, so repeated sends while loading add no more lines. */
  private loadingNoticeShown = false;

  constructor(
    private readonly tab: AgentTaskTabContext,
    private readonly target: AgentTaskComposerTarget,
    private readonly invoke: AgentTaskInvoke,
    private readonly onShown: (message: Message) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when this tab's sends belong to a sub-agent task (steer or refuse), never to a new run. */
  get ownsSends(): boolean { return this.tab.ownsSends }

  async steer(text: string, attachmentCount = 0): Promise<AgentTaskSteerResult> {
    const message = text.trim();
    const identity = this.tab.identity.value;
    // Fail closed: until the tab knows which task it shows, nothing leaves it.
    if (this.tab.pending.value) {
      const error = 'This tab is still loading the agent. Send again in a moment.';
      if (this.loadingNoticeShown) return { ok: false, error };
      this.loadingNoticeShown = true;
      return this.refuse(error);
    }
    if (!this.tab.active) return this.refuse('This message could not be sent from this tab.');
    if (attachmentCount > 0) return this.refuse('Files cannot be sent to a running agent. Send the message as text.');
    if (!message) return { ok: false, error: 'Type a message for the agent.' };
    if (!identity || this.tab.readOnly.value || !this.tab.canSteer(identity)) {
      return this.refuse('This agent has finished; messages can no longer reach it.');
    }
    const createdAt = this.now();
    const bubble: UserMessage = { id: asMessageId(`agent-steer-${ createdAt }-${ ++this.sequence }`), kind: 'user', text: message, createdAt };
    this.target.appendMessage(bubble);
    this.onShown(bubble);
    this.target.persistThread();
    let result: { ok?: boolean; error?: string } | null;
    try {
      result = await this.invoke('agents:message-job', identity.jobId, identity.taskIndex, message) as { ok?: boolean; error?: string } | null;
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (result?.ok) return { ok: true };
    return this.refuse(result?.error || 'The agent did not receive this message.');
  }

  private refuse(error: string): AgentTaskSteerResult {
    const notice: NoticeMessage = { id: asMessageId(`agent-steer-notice-${ this.now() }-${ ++this.sequence }`), kind: 'notice', text: error, createdAt: this.now() };
    this.target.appendMessage(notice);
    this.target.persistThread();
    return { ok: false, error };
  }
}
