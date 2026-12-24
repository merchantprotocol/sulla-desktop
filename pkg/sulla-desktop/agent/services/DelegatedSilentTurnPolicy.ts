// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import { SilentTurnLedger } from './SilentTurnLedger';

/** The durable task fields this policy reads (agent_jobs.tasks[i] jsonb). */
export interface SilentTurnTaskFields {
  status?:           string;
  waitReason?:       string;
  reminderSent?:     boolean;
  autoParkCount?:    number;
  silentTurnCount?:  number;
  consumedInputIds?: string[];
  returnedAt?:       number;
  /** Set once a no_progress_park alerted the manager; cleared by fresh input or resume. */
  noProgressBlockerPostedAt?: number;
  /** Optional worker thread id, used to address the park blocker. */
  threadId?:         string;
}

/** Fields this policy writes back onto the task record. */
export interface SilentTurnTaskPatch {
  waitReason?:       string;
  reminderSent?:     boolean;
  autoParkCount?:    number;
  silentTurnCount?:  number;
  consumedInputIds?: string[];
  wakeAt?:           number;
  noProgressBlockerPostedAt?: number;
}

export interface DelegatedSettlementCounters {
  reminderSent:    boolean;
  autoParkCount:   number;
  silentTurnCount: number;
}

/**
 * Durable rules for delegated turns that end with only "[SILENT]".
 *
 * The first silent-only turn gets the contract reminder; the next one parks
 * the task with NO timer (waitReason `no_progress_park`) and records the
 * stable ids of the input it already consumed. Only a genuinely new event (a
 * new message id, a child result, a wait timer) runs the task again; a wake
 * that carries only consumed ids is ignored. The counters live on the task
 * record, so a restart or a dormant wake never re-arms a fresh reminder loop,
 * and reset only when a tool call or genuinely new input happens.
 */
export class DelegatedSilentTurnPolicy {
  static readonly WAIT_REASON = 'no_progress_park';
  static readonly MAX_CONSUMED_INPUT_IDS = 200;

  constructor(private readonly ledger = new SilentTurnLedger()) {}

  counters(task: SilentTurnTaskFields | undefined): DelegatedSettlementCounters {
    const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    return {
      reminderSent:    task?.reminderSent === true,
      autoParkCount:   count(task?.autoParkCount),
      silentTurnCount: count(task?.silentTurnCount),
    };
  }

  /** Patch after a silent-only turn: one more consecutive silent turn. */
  silentTurnPatch(task: SilentTurnTaskFields | undefined): Pick<DelegatedSettlementCounters, 'silentTurnCount'> {
    return { silentTurnCount: this.counters(task).silentTurnCount + 1 };
  }

  /**
   * Patch after a tool call or genuinely new input; undefined when nothing is
   * armed. It also clears the park's blocker marker so a later park of the
   * same task alerts its manager again.
   */
  resetPatch(task: SilentTurnTaskFields | undefined): (DelegatedSettlementCounters & { noProgressBlockerPostedAt?: undefined }) | undefined {
    const current = this.counters(task);
    const blockerPosted = typeof task?.noProgressBlockerPostedAt === 'number';
    if (!current.reminderSent && current.autoParkCount === 0 && current.silentTurnCount === 0 && !blockerPosted) return undefined;
    return { reminderSent: false, autoParkCount: 0, silentTurnCount: 0, ...(blockerPosted ? { noProgressBlockerPostedAt: undefined } : {}) };
  }

  /** Patch that parks a task with no timer, remembering the input it already consumed. */
  parkPatch(task: SilentTurnTaskFields | undefined, consumedInputIds: readonly string[]): { waitReason: string; consumedInputIds: string[]; wakeAt: undefined } {
    const merged = [...new Set([...(task?.consumedInputIds ?? []), ...consumedInputIds])]
      .slice(-DelegatedSilentTurnPolicy.MAX_CONSUMED_INPUT_IDS);
    return { waitReason: DelegatedSilentTurnPolicy.WAIT_REASON, consumedInputIds: merged, wakeAt: undefined };
  }

  isNoProgressPark(task: SilentTurnTaskFields | undefined): boolean {
    return task?.status === 'parked' && task.waitReason === DelegatedSilentTurnPolicy.WAIT_REASON;
  }

  /** Stable ids of every non-assistant input in a transcript (what a turn read). */
  inputIds(messages: readonly ChatMessage[] | undefined): string[] {
    const ids = new Set<string>();
    for (const message of messages ?? []) {
      if (message?.role === 'assistant') continue;
      for (const id of this.messageInputIds(message)) ids.add(id);
    }
    return [...ids];
  }

  messageInputIds(message: ChatMessage): string[] {
    return this.ledger.captureInput([{ ...message, role: message.role === 'system' ? 'system' : 'user' } as ChatMessage]).stableInputIds;
  }

  /** Stable ids a dispatched (dormant) wake carries in its delivery metadata. */
  wakeInputIds(metadata: Record<string, unknown> | undefined): string[] {
    if (!metadata) return [];
    return this.ledger.captureInput([{ role: 'user', content: '', metadata } as ChatMessage]).stableInputIds;
  }

  /**
   * True when a wake for a no_progress_park task carries only input the task
   * already consumed. An id-less wake is never stale: it may be a new event.
   */
  isStaleWake(task: SilentTurnTaskFields | undefined, wakeIds: readonly string[]): boolean {
    if (!this.isNoProgressPark(task) || wakeIds.length === 0) return false;
    const consumed = new Set(task?.consumedInputIds ?? []);
    return wakeIds.every(id => consumed.has(id));
  }

  /** True when this input message is not one the task already consumed. */
  isFreshInput(message: ChatMessage, consumed: ReadonlySet<string>): boolean {
    const ids = this.messageInputIds(message);
    return ids.length === 0 || ids.some(id => !consumed.has(id));
  }
}
