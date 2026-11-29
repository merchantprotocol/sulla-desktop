// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CHAT_PANE_SHOW_CHANNEL, type ChatPaneShowEvent } from '@pkg/shared/chatPane';

import type { ChatPaneController, ChatPaneShowOutcome } from './ChatPaneController';

/** The renderer IPC surface the listener needs (Electron's ipcRenderer satisfies it). */
export interface ChatPaneEventSource {
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, ...args: any[]) => void): unknown;
}

/** Subscribes to `chat-pane:show` and forwards only this chat's events to its controller. */
export class ChatPaneShowListener {
  private readonly handler = (_event: unknown, payload: unknown): void => { this.receive(payload) };
  private started = false;

  constructor(
    private readonly source: ChatPaneEventSource,
    private readonly controller: ChatPaneController,
    private readonly onOutcome: (outcome: ChatPaneShowOutcome, event: ChatPaneShowEvent) => void = () => undefined,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.source.on(CHAT_PANE_SHOW_CHANNEL, this.handler);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.source.removeListener(CHAT_PANE_SHOW_CHANNEL, this.handler);
  }

  private receive(payload: unknown): void {
    if (!payload || typeof payload !== 'object') return;
    const event = payload as ChatPaneShowEvent;
    // Another chat's pane event is never applied here, even transiently.
    if (!this.controller.threadId || event.threadId !== this.controller.threadId) return;
    if (event.origin !== 'agent' && event.origin !== 'user') return;
    this.onOutcome(this.controller.apply(event), event);
  }
}
