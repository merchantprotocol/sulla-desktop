// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Artifact } from '../models/Artifact';
import type { Message } from '../models/Message';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PluginHostNavigateEvent } from '@pkg/shared/plugins/PluginHostIpc';

export interface PluginNavigateIpc {
  on(channel: 'plugin-host:navigate', listener: (event: unknown, payload: PluginHostNavigateEvent) => void): unknown;
  removeListener(channel: 'plugin-host:navigate', listener: (event: unknown, payload: PluginHostNavigateEvent) => void): unknown;
}

/** The chat this handler serves, and the existing core UI paths it routes into. Nothing here acts for the user. */
export interface PluginNavigationTarget {
  /** This chat's backend thread id; only navigate events for it are handled. */
  threadId(): string | undefined;
  /** Only the chat tab on screen follows a plugin's jump. */
  isActive(): boolean;
  messages(): readonly Message[];
  decisions(): readonly DecisionRecord[];
  artifacts(): readonly Artifact[];
  /** The transcript's existing `chat:jump-to-message` path. */
  jumpToMessage(messageId: string): void;
  /** The chat-local decision path: For You when enabled, otherwise the real Decide screen. */
  showDecision(decisionId: string): void;
  /** The existing AgentResultActions.openAgent path for a decision raised in a linked agent's chat. */
  openAgent(target: { agentId?: string; label: string; threadId?: string }): boolean;
  /** The existing artifact pane show. */
  showArtifact(artifact: Artifact): void;
  /** The existing `files-ui:open-file` path. */
  openFile(fileId: string): void;
}

/** Routes chat-local decision jumps around the optional built-in drawer without changing its setting. */
export interface PluginDecisionNavigationTarget {
  drawerEnabled(): boolean;
  showForYou(decisionId: string): void;
  openDecide(decisionId: string): void;
}

export class PluginDecisionNavigation {
  constructor(private readonly target: PluginDecisionNavigationTarget) {}

  open(decisionId: string): boolean {
    if (typeof decisionId !== 'string' || !decisionId.trim()) return false;
    if (this.target.drawerEnabled()) this.target.showForYou(decisionId);
    else this.target.openDecide(decisionId);
    return true;
  }
}

/** Routes a plugin's `chat.navigate` request (relayed by main as `plugin-host:navigate`) into core UI. */
export class PluginNavigationHandler {
  private listening = false;

  constructor(private readonly ipc: PluginNavigateIpc, private readonly target: PluginNavigationTarget) {}

  start(): void {
    if (this.listening) return;
    this.listening = true;
    this.ipc.on('plugin-host:navigate', this.onNavigate);
  }

  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    this.ipc.removeListener('plugin-host:navigate', this.onNavigate);
  }

  /** Returns true when the event was for this chat and was routed somewhere. */
  handle(event: PluginHostNavigateEvent): boolean {
    if (!event || typeof event.id !== 'string' || !event.id) return false;
    const threadId = this.target.threadId();
    if (!threadId || event.threadId !== threadId || !this.target.isActive()) return false;
    switch (event.kind) {
      case 'message': return this.toMessage(event.id);
      case 'decision': return this.toDecision(event.id, threadId);
      case 'artifact': return this.toArtifact(event.id);
      case 'file':
        this.target.openFile(event.id);
        return true;
      default: return false;
    }
  }

  private toMessage(messageId: string): boolean {
    if (!this.target.messages().some(message => String(message.id) === messageId)) return false;
    this.target.jumpToMessage(messageId);
    return true;
  }

  private toDecision(decisionId: string, threadId: string): boolean {
    const message = this.target.messages().find(candidate =>
      (candidate.kind === 'tool_question' && candidate.questionId === decisionId) ||
      (candidate.kind === 'tool_approval' && candidate.approvalId === decisionId));
    if (message) {
      this.target.jumpToMessage(String(message.id));
      return true;
    }
    const record = this.target.decisions().find(candidate => candidate.id === decisionId);
    if (!record) return false;
    if (record.conversationId && record.conversationId !== threadId) {
      return this.target.openAgent({ threadId: record.conversationId, agentId: record.channel, label: record.title });
    }
    this.target.showDecision(decisionId);
    return true;
  }

  private toArtifact(artifactId: string): boolean {
    const artifact = this.target.artifacts().find(candidate => String(candidate.id) === artifactId);
    if (!artifact) return false;
    this.target.showArtifact(artifact);
    return true;
  }

  private readonly onNavigate = (_event: unknown, payload: PluginHostNavigateEvent): void => {
    this.handle(payload);
  };
}
