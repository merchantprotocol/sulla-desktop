// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PendingChatTurnRecord, PendingChatTurnRepository } from '../database/repositories/PendingChatTurnRepository';

export interface PendingChatTurnProofs {
  answered: ReadonlySet<string>;
  handedOff: ReadonlySet<string>;
}

export interface PendingChatTurnProofReader {
  read(channelId: string, threadId: string): Promise<PendingChatTurnProofs>;
}

export interface ThreadStateReader {
  load(threadId: string): Promise<{ metadata?: Record<string, unknown> } | null>;
}

/** Reads positive turn-end/handoff stamps written in the persisted thread state. */
export class ThreadStatePendingChatTurnProofReader implements PendingChatTurnProofReader {
  constructor(private readonly threadStates: ThreadStateReader) {}

  async read(channelId: string, threadId: string): Promise<PendingChatTurnProofs> {
    const state = await this.threadStates.load(threadId);
    if (!state) return { answered: new Set(), handedOff: new Set() };
    const ownerChannel = state.metadata?.wsChannel;
    if (typeof ownerChannel === 'string' && ownerChannel !== channelId) return { answered: new Set(), handedOff: new Set() };
    return {
      answered: this.readIds(state.metadata?.answeredPendingUserTurnIds),
      handedOff: this.readIds(state.metadata?.handedOffPendingUserTurnIds),
    };
  }

  private readIds(value: unknown): ReadonlySet<string> {
    if (!Array.isArray(value)) return new Set();
    return new Set(value.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)));
  }
}

export interface StartupPendingChatTurnRecoveryOptions {
  random?: () => number;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  maxAttempts?: number;
  pollIntervalMs?: number;
}

/** Startup sweeper; it only settles rows after their recorded runtime lease is dead. */
export class StartupPendingChatTurnRecoveryService {
  private readonly controller = new AbortController();
  private runPromise?: Promise<void>;
  private firstSweepResolve?: () => void;
  private readonly firstSweepPromise = new Promise<void>(resolve => { this.firstSweepResolve = resolve });
  private readonly random: () => number;
  private readonly wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  private readonly onRetry: (error: unknown, attempt: number, delayMs: number) => void;
  private readonly maxAttempts: number;
  private readonly pollIntervalMs: number;

  constructor(
    private readonly turns: Pick<PendingChatTurnRepository, 'findDeadOwned' | 'settleDeadOwned'>
      & Partial<Pick<PendingChatTurnRepository, 'hasLiveOwned'>>,
    private readonly runtimeId: string,
    private readonly proofs: PendingChatTurnProofReader,
    options: StartupPendingChatTurnRecoveryOptions = {},
  ) {
    this.random = options.random ?? Math.random;
    this.wait = options.wait ?? this.defaultWait.bind(this);
    this.onRetry = options.onRetry ?? ((error, attempt, delayMs) => {
      console.warn(`[StartupPendingChatTurnRecovery] retry ${ attempt } in ${ delayMs }ms:`, error);
    });
    this.maxAttempts = options.maxAttempts ?? 3;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
  }

  /** Resolves after the first successful sweep; later passes only watch for dead leases. */
  start(): Promise<void> {
    this.runPromise ??= this.sweepUntilStopped();
    return this.firstSweepPromise;
  }

  /** Exposed for deterministic integration tests; it does no in-session reclaim. */
  async sweepOnce(): Promise<void> {
    const rows = await this.turns.findDeadOwned(this.runtimeId);
    for (const row of rows) {
      if (this.controller.signal.aborted) return;
      // SQL's status/owner/attempt CAS makes repeated sweeps safe. Avoid a
      // process-local settled set: another runtime can reclaim this row and
      // die later while this recovery watcher is still alive.
      try {
        await this.settle(row);
      } catch (error) {
        if (this.controller.signal.aborted) return;
        console.warn('[StartupPendingChatTurnRecovery] Failed to settle one pending chat turn; continuing sweep:', error);
      }
    }
  }

  stop(): void {
    this.controller.abort();
    this.firstSweepResolve?.();
  }

  private async settle(row: PendingChatTurnRecord): Promise<boolean> {
    const proof = await this.proofs.read(row.channelId, row.threadId);
    let result: 'requeued' | 'completed' | 'handed_off' | 'failed';
    if (proof.answered.has(row.sendId)) result = 'completed';
    else if (proof.handedOff.has(row.sendId)) result = 'handed_off';
    else if (row.resumeAttempts >= this.maxAttempts) result = 'failed';
    else result = 'requeued';
    return this.turns.settleDeadOwned(row, this.runtimeId, result);
  }

  private async sweepUntilStopped(): Promise<void> {
    let attempt = 0;
    while (!this.controller.signal.aborted) {
      try {
        await this.sweepOnce();
        attempt = 0;
        this.firstSweepResolve?.();
        // Keep a cheap probe alive for the process lifetime. Peers can start
        // after our initial startup sweep and later die while holding work.
        await this.wait(this.nextPollDelay(), this.controller.signal);
      } catch (error) {
        if (this.controller.signal.aborted) return;
        attempt++;
        const ceiling = Math.min(30_000, 500 * 2 ** Math.min(attempt - 1, 6));
        const delayMs = Math.max(1, Math.round(ceiling * (0.5 + this.random())));
        this.onRetry(error, attempt, delayMs);
        await this.wait(delayMs, this.controller.signal);
      }
    }
  }

  private nextPollDelay(): number {
    const delay = this.pollIntervalMs * (0.75 + this.random() * 0.5);
    return Math.max(1, Math.round(delay));
  }

  private defaultWait(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal.aborted) { resolve(); return }
      const timer = setTimeout(done, milliseconds);
      timer.unref?.();
      const onAbort = (): void => done();
      function done(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
