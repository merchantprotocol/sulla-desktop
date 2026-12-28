// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import {
  DESKTOP_TAB_COMMANDS,
  type DesktopTabActionReply,
  type DesktopTabCommand,
  type DesktopTabListReply,
} from '@pkg/shared/DesktopTabCommands';

/** The renderer webContents that owns the tab strip. */
export interface DesktopTabRendererContents {
  send(channel: string, payload: unknown): void;
  isDestroyed(): boolean;
}

export interface DesktopTabWindowPort {
  /** The Sulla window whose tab strip the tools act on, or null when none is open. */
  tabStripContents(): DesktopTabRendererContents | null;
}

export type DesktopTabReplyListener = (event: { sender: unknown }, reply: unknown) => void;

export interface DesktopTabReplyPort {
  once(channel: string, listener: DesktopTabReplyListener): void;
  removeListener(channel: string, listener: DesktopTabReplyListener): void;
}

export interface DesktopTabTimerPort {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export class SystemDesktopTabTimers implements DesktopTabTimerPort {
  setTimeout(callback: () => void, delayMs: number): unknown { return globalThis.setTimeout(callback, delayMs); }
  clearTimeout(handle: unknown): void { globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>); }
}

export const DESKTOP_TAB_RENDERER_TIMEOUT_MS = 5_000;

/**
 * Request/response over the existing `agent-command` channel: main sends a
 * command with a fresh requestId, the renderer answers on
 * `agent-command-result:<requestId>`. Replies from any other webContents are
 * rejected, so a web page can never answer for the tab strip.
 */
export class DesktopTabRendererBridge {
  constructor(
    private readonly windows: DesktopTabWindowPort,
    private readonly replies: DesktopTabReplyPort,
    private readonly timers: DesktopTabTimerPort = new SystemDesktopTabTimers(),
    private readonly createId: () => string = randomUUID,
    private readonly timeoutMs: number = DESKTOP_TAB_RENDERER_TIMEOUT_MS,
  ) {}

  list(): Promise<DesktopTabListReply> {
    return this.request<DesktopTabListReply>(DESKTOP_TAB_COMMANDS.list, {}).then(reply => ({
      activeTabId: typeof reply?.activeTabId === 'string' ? reply.activeTabId : null,
      tabs:        Array.isArray(reply?.tabs) ? reply.tabs : [],
    }));
  }

  focus(tabId: string): Promise<DesktopTabActionReply> {
    return this.request<DesktopTabActionReply>(DESKTOP_TAB_COMMANDS.focus, { tabId });
  }

  close(tabId: string): Promise<DesktopTabActionReply> {
    return this.request<DesktopTabActionReply>(DESKTOP_TAB_COMMANDS.close, { tabId });
  }

  private request<T>(command: DesktopTabCommand, payload: Record<string, unknown>): Promise<T> {
    const contents = this.windows.tabStripContents();
    if (!contents || contents.isDestroyed()) return Promise.reject(new Error('Sulla Desktop window is not open, so its tabs cannot be reached.'));
    const requestId = this.createId();
    const channel = `agent-command-result:${ requestId }`;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        this.timers.clearTimeout(timer);
        this.replies.removeListener(channel, onReply);
        if (error) reject(error);
        else resolve(value as T);
      };
      const onReply: DesktopTabReplyListener = (event, reply) => {
        if (event.sender !== contents) {
          finish(new Error('Rejected a tab reply from an untrusted sender.'));
          return;
        }
        finish(null, reply as T);
      };
      const timer = this.timers.setTimeout(() => finish(new Error(`Sulla Desktop did not answer ${ command } within ${ this.timeoutMs } ms.`)), this.timeoutMs);
      this.replies.once(channel, onReply);
      try {
        contents.send('agent-command', { command, requestId, ...payload });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}
