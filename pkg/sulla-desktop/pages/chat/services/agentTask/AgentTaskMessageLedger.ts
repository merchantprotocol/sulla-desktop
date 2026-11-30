// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message } from '../../models/Message';

/**
 * Identity keys for one sub-agent tab, so history read from its log and events
 * streamed live from its run are each shown once:
 *   - message id (hydrated ids are stable per log entry, so a reopen matches the restored copy)
 *   - tool call id (hydrated `callId`; live cards carry it as `toolRunId`, also in `<ts>_tool_<id>`)
 *   - kind + whitespace-normalised text for what the agent was told or said
 */
export class AgentTaskMessageLedger {
  private readonly shown = new Map<string, Message>();

  /** Rebuilds the ledger from what the tab already shows. */
  reset(messages: readonly Message[]): void {
    this.shown.clear();
    for (const message of messages) this.remember(message);
  }

  remember(message: Message): void {
    for (const key of this.keysFor(message)) if (!this.shown.has(key)) this.shown.set(key, message);
  }

  /** The message already shown for the same entry, call or words, if any. */
  match(message: Message): Message | undefined {
    for (const key of this.keysFor(message)) {
      const shown = this.shown.get(key);
      if (shown) return shown;
    }
    return undefined;
  }

  has(message: Message): boolean {
    return this.match(message) !== undefined;
  }

  keysFor(message: Message): string[] {
    const keys = [`id:${ String(message.id) }`];
    if (message.kind === 'tool') {
      const callId = message.toolPayloadRef?.toolRunId || String(message.id).match(/_tool_(.+)$/)?.[1];
      if (callId) keys.push(`tool:${ callId }`);
      return keys;
    }
    if (message.kind === 'user' || message.kind === 'sulla') {
      const text = this.normalize(message.text);
      if (text) keys.push(`${ message.kind }:${ text }`);
    }
    return keys;
  }

  private normalize(text: unknown): string {
    return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  }
}
