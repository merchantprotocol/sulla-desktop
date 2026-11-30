// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message } from '../../models/Message';

import { AgentTaskTranscriptMapper } from './AgentTaskTranscriptMapper';

/**
 * Pairs what one sub-agent tab shows so history read from its log and events streamed
 * live from its run (or the tab's own optimistic steering bubbles) are each shown once.
 *
 * Stable keys first:
 *   - message id (hydrated ids are stable per log entry, so a reopen matches the restored copy)
 *   - tool call id (hydrated `callId`; live cards carry it as `toolRunId`, also in `<ts>_tool_<id>`)
 *
 * Words are only a fallback, and a strict one-to-one pairing: a log entry and a message that
 * did not come from the log pair up only when they have the same kind and words, were made
 * within `windowMs` of each other, neither was paired before, and exactly one candidate fits.
 * A paired message is consumed, so two identical steers never collapse into one.
 */
export class AgentTaskMessageLedger {
  static readonly defaultWindowMs = 120_000;

  private readonly byId = new Map<string, Message>();
  private readonly byToolCall = new Map<string, Message>();
  /** Unpaired user/sulla messages by `kind:words`. */
  private readonly unpaired = new Map<string, Message[]>();
  /** Ids already paired by words; kept across `reset` for the life of the ledger. */
  private readonly paired = new Set<string>();

  constructor(private readonly windowMs = AgentTaskMessageLedger.defaultWindowMs) {}

  /** Rebuilds the index from what the tab shows now; earlier word pairings stay consumed. */
  reset(messages: readonly Message[]): void {
    this.byId.clear();
    this.byToolCall.clear();
    this.unpaired.clear();
    for (const message of messages) this.remember(message);
  }

  remember(message: Message): void {
    const id = String(message.id);
    if (!this.byId.has(id)) this.byId.set(id, message);
    const callId = this.toolCallId(message);
    if (callId && !this.byToolCall.has(callId)) this.byToolCall.set(callId, message);
    const words = this.wordsKey(message);
    if (!words || this.paired.has(id)) return;
    const pool = this.unpaired.get(words) ?? [];
    if (!pool.some(item => String(item.id) === id)) pool.push(message);
    this.unpaired.set(words, pool);
  }

  /**
   * The message already shown for the same entry or tool call, or the single unpaired
   * message with the same words from the other origin (log vs live). A words match is
   * consumed: it can never pair with anything else.
   */
  claim(message: Message): Message | undefined {
    const byId = this.byId.get(String(message.id));
    if (byId) return byId;
    const callId = this.toolCallId(message);
    if (callId) return this.byToolCall.get(callId);
    const words = this.wordsKey(message);
    if (!words || this.paired.has(String(message.id))) return undefined;
    const fromLog = AgentTaskMessageLedger.isLogged(message);
    const candidates = (this.unpaired.get(words) ?? []).filter(item =>
      AgentTaskMessageLedger.isLogged(item) !== fromLog && Math.abs(item.createdAt - message.createdAt) <= this.windowMs);
    if (candidates.length !== 1) return undefined;
    const [match] = candidates;
    this.paired.add(String(match.id));
    this.paired.add(String(message.id));
    this.unpaired.set(words, (this.unpaired.get(words) ?? []).filter(item => item !== match));
    return match;
  }

  private static isLogged(message: Message): boolean {
    return AgentTaskTranscriptMapper.entryIdOf(String(message.id)) !== undefined;
  }

  private toolCallId(message: Message): string | undefined {
    if (message.kind !== 'tool') return undefined;
    return message.toolPayloadRef?.toolRunId || String(message.id).match(/_tool_(.+)$/)?.[1];
  }

  private wordsKey(message: Message): string | undefined {
    if (message.kind !== 'user' && message.kind !== 'sulla') return undefined;
    const text = typeof message.text === 'string' ? message.text.replace(/\s+/g, ' ').trim() : '';
    return text ? `${ message.kind }:${ text }` : undefined;
  }
}
