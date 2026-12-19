// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkspaceChatPromptMode } from '@pkg/shared/workspaceTabRequest';

export interface InitialPromptHandoffPorts {
  startedNewThread: boolean;
  getMessageCount(): number;
  getThreadId(): string;
  isUnmounted(): boolean;
  awaitRestoreReady(): Promise<void>;
  nextTick(): Promise<void>;
  onConsumed(): void;
  sendPrompt(prompt: string): void;
  dispatchDraft(threadId: string, text: string): void;
}

/**
 * One-shot handoff for `initialPrompt` / `initialPromptMode` on a chat tab.
 * Marks itself consumed and clears the tab prop immediately so remounts or
 * restores can never double-send or replay a prompt.
 */
export class InitialPromptHandoff {
  private consumed = false;

  constructor(private readonly ports: InitialPromptHandoffPorts) {}

  get isConsumed(): boolean {
    return this.consumed;
  }

  async tryConsume(rawPrompt: string | undefined, mode?: WorkspaceChatPromptMode): Promise<boolean> {
    const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : '';
    if (this.consumed || !prompt) return false;

    this.consumed = true;
    this.ports.onConsumed();

    if (mode === 'prefill') {
      if (!this.ports.startedNewThread) {
        await this.ports.awaitRestoreReady();
      }
      await this.ports.nextTick();
      if (this.ports.isUnmounted()) return false;
      if (!this.ports.startedNewThread && this.ports.getMessageCount() > 0) return false;

      this.ports.dispatchDraft(this.ports.getThreadId(), prompt);

      return true;
    }

    await this.ports.awaitRestoreReady();
    await this.ports.nextTick();
    if (this.ports.isUnmounted()) return false;
    if (!this.ports.startedNewThread && this.ports.getMessageCount() > 0) return false;

    this.ports.sendPrompt(prompt);

    return true;
  }
}
