// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Decides whether an output-less delegated wake can safely be retried later. */
export class DelegatedWakeSettlementPolicy {
  static readonly MAX_EMPTY_WAKES = 3;

  shouldPark(input: { liveChildren: number; pendingWait: boolean; consecutiveEmptyWakes: number }): boolean {
    return (input.liveChildren > 0 || input.pendingWait) && input.consecutiveEmptyWakes < DelegatedWakeSettlementPolicy.MAX_EMPTY_WAKES;
  }

  /** Longest backoff a re-parked empty wake waits before trying again. */
  static readonly MAX_RETRY_WAIT_SECONDS = 15 * 60;
  static readonly BASE_RETRY_WAIT_SECONDS = 60;
  /**
   * Hard ceiling on consecutive empty wakes parked for live work below. Past
   * it the task raises a blocker and stops scheduling its own retry timers;
   * only a real wake (a child completion or a message) runs it again.
   */
  static readonly MAX_PARKED_EMPTY_WAKES = 12;

  /**
   * What to do after a turn and its retry both produced nothing.
   * - park: something will wake the task again. Open children or deeper
   *   descendants always park (never fail): failing a manager with live
   *   work below it strands every later completion. The caller re-queues
   *   unconsumed completions to the manager's own inbox and schedules a
   *   backoff timer (retryWaitSeconds) so the retry happens even if no
   *   other wake arrives.
   * - block: as park, but MAX_PARKED_EMPTY_WAKES is reached. The caller
   *   raises a blocker to the parent and parks without a retry timer, so the
   *   task never loops silently on its own.
   * - settle: nothing was waiting to be consumed, so hand the turn back to the
   *   ordinary settlement loop (contract reminder, then bounded auto-park).
   *   An empty reminder/ordinary turn must never kill the job outright.
   * - fail: nothing runs below the task and it has produced nothing
   *   MAX_EMPTY_WAKES times in a row.
   */
  emptyTurnAction(input: { liveChildren: number; descendantsRunning?: number; pendingWait: boolean; consecutiveEmptyWakes: number; pendingCompletions: number; quotaWait?: boolean }): 'park' | 'block' | 'settle' | 'fail' {
    if (input.quotaWait) return 'park';
    if (input.liveChildren > 0 || (input.descendantsRunning ?? 0) > 0) {
      return input.consecutiveEmptyWakes >= DelegatedWakeSettlementPolicy.MAX_PARKED_EMPTY_WAKES ? 'block' : 'park';
    }
    if (input.consecutiveEmptyWakes >= DelegatedWakeSettlementPolicy.MAX_EMPTY_WAKES) return 'fail';
    if (input.pendingWait || input.pendingCompletions > 0) return 'park';
    return 'settle';
  }

  /** Exponential backoff for the timer that re-wakes a parked empty turn: 60 s, 120 s, 240 s ... capped at 15 min. */
  retryWaitSeconds(consecutiveEmptyWakes: number): number {
    const exponent = Math.max(0, Math.min(10, consecutiveEmptyWakes - 1));
    return Math.min(DelegatedWakeSettlementPolicy.MAX_RETRY_WAIT_SECONDS, DelegatedWakeSettlementPolicy.BASE_RETRY_WAIT_SECONDS * 2 ** exponent);
  }

  reason(liveChildren: number): string {
    return `empty wake turn; parked with ${ liveChildren } live children`;
  }

  isEmptyWakeReason(reason: string | undefined): boolean {
    return /^empty wake turn; parked with \d+ live children$/.test(reason ?? '');
  }

  completionUpdate(task: { emptyWakeCount?: number; waitReason?: string }): { emptyWakeCount: number; waitReason?: undefined } | undefined {
    if ((task.emptyWakeCount ?? 0) <= 0) return undefined;
    return {
      emptyWakeCount: 0,
      ...(this.isEmptyWakeReason(task.waitReason) ? { waitReason: undefined } : {}),
    };
  }
}
