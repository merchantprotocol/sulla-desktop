// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from './BaseLanguageModel';
import { isSystemSteer } from '../utils/steerChannel';

/**
 * Decides when a steer may be written into a running Claude Code turn.
 *
 * Claude folds a stdin message into the current turn only at a tool boundary.
 * A message written while Claude is writing its final answer becomes a
 * follow-up model turn inside the same reply stream: the real answer is
 * demoted to an interim bubble and the follow-up must close with a second
 * full reply. A human "Send now" is a real follow-up and is always written.
 * A system input (sub-agent decision or result, orchestrator or agent-inbox
 * message) is written only while a tool is running, so Claude reads it
 * before it answers. Otherwise it stays pending and the graph delivers it
 * after this turn as its own model call.
 *
 * A steer is written to stdin at most once per turn. A parent-input wait (a
 * sub-agent completion) stays `steerPending` after its stdin write until the
 * provider confirms the boundary, so it is still offered again when the next
 * tool starts; writing it a second time would deliver the result twice.
 */
export class ClaudeSteerAdmission {
  private readonly written = new WeakSet<ChatMessage>();
  private readonly writtenIds = new Set<string>();

  constructor(private readonly toolsInFlight: () => number) {}

  admits(message: ChatMessage): boolean {
    if (this.wasWritten(message)) return false;
    return !isSystemSteer(message) || this.toolsInFlight() > 0;
  }

  /** Record a successful stdin write so this turn never writes the steer again. */
  recordWritten(message: ChatMessage): void {
    this.written.add(message);
    for (const id of this.identities(message)) this.writtenIds.add(id);
  }

  private wasWritten(message: ChatMessage): boolean {
    return this.written.has(message) || this.identities(message).some(id => this.writtenIds.has(id));
  }

  /** Durable ids that survive a message object being copied: its own id and its parent-input ids. */
  private identities(message: ChatMessage): string[] {
    const ids: string[] = [];
    const messageId = (message as any)?.id;
    if (typeof messageId === 'string' && messageId) ids.push(`message:${ messageId }`);
    const waits = (message as any)?.metadata?.parentInputWait;
    if (Array.isArray(waits)) {
      for (const wait of waits) if (typeof wait?.inputId === 'string' && wait.inputId) ids.push(`input:${ wait.inputId }`);
    }
    return ids;
  }
}
