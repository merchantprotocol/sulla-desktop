// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DelegatedSilentTurnPolicy } from './DelegatedSilentTurnPolicy';
import { SilentReplyClassifier } from './SilentReplyClassifier';
import { TurnOutputCounter } from './TurnOutputCounter';

/**
 * Detects whether one delegated graph turn produced real output.
 *
 * The {@link TurnOutputCounter} is the ONLY signal. It advances on a non-blank
 * streamed token, an assistant reply appended by BaseNode.appendResponse, a
 * Sulla tool batch (ToolExecutor) and a provider-managed (Claude Code / Codex
 * CLI) tool call or file patch.
 *
 * Inspecting `state.messages` is unreliable in both directions: counting
 * assistant messages misses trimmed histories and CLI-run tools, and
 * comparing message object identity counts rewritten history as new output
 * (SubconsciousMiddleware.applyPendingBackground splices JSON-cloned snapshot
 * messages in at the start of every turn), which would acknowledge child
 * completions the manager never read. Activity timestamps are no signal
 * either: BaseNode stamps them on every model call and heartbeat.
 *
 * A turn whose only output is a "[SILENT]" reply (no tool call) is NOT
 * progress, even though its streamed tokens advanced the counter: counting it
 * reset every empty-turn cap and let a worker loop on a re-delivered message.
 */
export class DelegatedTurnProgressProbe {
  private readonly priorOutputCount: number;
  private readonly priorToolEvidence: number;
  private readonly priorLastAssistant: unknown;
  /** Stable ids of the input this turn's prompt carried, captured before it ran. */
  readonly turnInputIds: string[];

  constructor(
    private readonly state: any,
    private readonly classifier = new SilentReplyClassifier(),
    silentPolicy = new DelegatedSilentTurnPolicy(),
  ) {
    this.priorOutputCount = this.outputCount();
    this.priorToolEvidence = this.toolEvidence();
    this.priorLastAssistant = this.lastAssistant();
    this.turnInputIds = silentPolicy.inputIds(this.messages());
  }

  madeProgress(): boolean {
    return this.outputCount() !== this.priorOutputCount && !this.silentOnly();
  }

  /** The turn produced output, called no tool and its reply is only "[SILENT]". */
  silentOnly(): boolean {
    if (this.outputCount() === this.priorOutputCount || this.toolCallsMade()) return false;
    const last = this.lastAssistant();
    if (!last || last === this.priorLastAssistant) return false;
    return this.classifier.isSilentOnly(this.text(last.content));
  }

  /** A Sulla tool batch or a tool-use reply was appended during this turn. */
  toolCallsMade(): boolean {
    return this.toolEvidence() > this.priorToolEvidence;
  }

  /** A quota refusal must be parked, never retried as an empty turn. */
  waitingOnQuota(): boolean {
    const wait = this.state?.metadata?.quotaWait;
    return !!wait && typeof wait === 'object' && typeof wait.providerId === 'string' && Number.isFinite(wait.untilMs);
  }

  private outputCount(): number {
    return new TurnOutputCounter(this.state?.metadata).read();
  }

  private messages(): any[] {
    return Array.isArray(this.state?.messages) ? this.state.messages : [];
  }

  private lastAssistant(): any {
    const messages = this.messages();
    for (let index = messages.length - 1; index >= 0; index--) if (messages[index]?.role === 'assistant') return messages[index];
    return undefined;
  }

  private toolEvidence(): number {
    return this.messages().filter(message => message?.role === 'tool'
      || (message?.role === 'assistant' && ((message.tool_calls ?? message.toolCalls)?.length > 0
        || (Array.isArray(message.content) && message.content.some((block: any) => block?.type === 'tool_use'))))).length;
  }

  private text(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((block: any) => typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : '').join('');
    return '';
  }
}
