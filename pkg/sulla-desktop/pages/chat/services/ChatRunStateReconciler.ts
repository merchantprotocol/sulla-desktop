// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref, watch, type InjectionKey, type Ref, type WatchStopHandle } from 'vue';

import type { ChatController } from '../controller/ChatController';

export interface ChatRunStateIpc {
  invoke(channel: 'chat:run-state', scope: string, backendThreadId: string): Promise<unknown>;
}

type ReconciledChatController = Pick<ChatController,
  'thread' | 'remoteRunning' | 'runGeneration' | 'lastLocalSendAt' | 'isRunning' | 'restoreActiveRun' | 'reconcileIdleFromBackend'>;

interface InFlightRunStateCheck {
  generation: number;
  manual: boolean;
  promise: Promise<void>;
}

/** Thread-scoped authority check for local run UI, guarded against stale renderer responses. */
export class ChatRunStateReconciler {
  static readonly RECHECK_INTERVAL_MS = 15_000;
  static readonly CHECK_TIMEOUT_MS = 10_000;
  static readonly LOCAL_SEND_GRACE_MS = 5_000;

  readonly checking: Ref<boolean> = ref(false);

  private readonly inFlight = new Map<string, InFlightRunStateCheck>();
  private readonly stopThreadWatch: WatchStopHandle;
  private stalledInterval: ReturnType<typeof setInterval> | null = null;
  private stalledThreadId: string | null = null;
  private stalled = false;
  private disposed = false;

  constructor(
    private readonly controller: ReconciledChatController,
    private readonly ipc: ChatRunStateIpc,
    private readonly tabId?: string,
    private readonly recheckIntervalMs = ChatRunStateReconciler.RECHECK_INTERVAL_MS,
    private readonly checkTimeoutMs = ChatRunStateReconciler.CHECK_TIMEOUT_MS,
    private readonly localSendGraceMs = ChatRunStateReconciler.LOCAL_SEND_GRACE_MS,
  ) {
    this.stopThreadWatch = watch(() => controller.thread.value.id, () => {
      this.clearStalledInterval();
      if (this.stalled) this.startStalledInterval();
    }, { flush: 'sync' });
  }

  /** One check at a time per backend thread; rapid UI clicks share the same promise. */
  checkNow({ manual = false }: { manual?: boolean } = {}): Promise<void> {
    if (this.disposed || this.controller.remoteRunning.value) return Promise.resolve();
    const threadId = this.controller.thread.value.id;
    const backendThreadId = this.controller.thread.value.backendThreadId;
    if (!backendThreadId) return Promise.resolve();

    const runGeneration = this.controller.runGeneration;
    const existing = this.inFlight.get(backendThreadId);
    if (existing && existing.generation === runGeneration && (!manual || existing.manual)) return existing.promise;

    const settlementCutoff = Date.now();
    const pending = this.reconcile(threadId, backendThreadId, runGeneration, settlementCutoff, manual);
    const tracked = pending.finally(() => {
      if (this.inFlight.get(backendThreadId)?.promise === tracked) this.inFlight.delete(backendThreadId);
      this.checking.value = this.inFlight.size > 0;
    });
    this.inFlight.set(backendThreadId, { generation: runGeneration, manual, promise: tracked });
    this.checking.value = true;
    return tracked;
  }

  /** Start or stop the periodic status check while this transcript is visibly stalled. */
  setStalled(stalled: boolean): void {
    if (this.disposed) return;
    this.stalled = stalled;
    if (!stalled) {
      this.clearStalledInterval();
      return;
    }
    if (this.stalledInterval !== null && this.stalledThreadId === this.controller.thread.value.id) return;
    this.clearStalledInterval();
    this.startStalledInterval();
  }

  private startStalledInterval(): void {
    if (this.disposed || !this.stalled) return;
    this.stalledThreadId = this.controller.thread.value.id;
    this.stalledInterval = setInterval(() => {
      if (this.disposed || this.controller.thread.value.id !== this.stalledThreadId) {
        this.setStalled(false);
        return;
      }
      if (!this.controller.remoteRunning.value) void this.checkNow().catch(() => undefined);
    }, this.recheckIntervalMs);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stalled = false;
    this.clearStalledInterval();
    this.stopThreadWatch();
    this.checking.value = false;
  }

  private async reconcile(threadId: string, backendThreadId: string, runGeneration: number, settlementCutoff: number, manual: boolean): Promise<void> {
    let backendRunState: unknown;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Chat run-state check timed out')), this.checkTimeoutMs);
      });
      backendRunState = await Promise.race([
        this.ipc.invoke('chat:run-state', 'sulla-desktop', backendThreadId),
        timedOut,
      ]);
    } catch {
      return;
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
    if (this.disposed || this.controller.thread.value.id !== threadId ||
      this.controller.thread.value.backendThreadId !== backendThreadId ||
      this.controller.remoteRunning.value || this.controller.runGeneration !== runGeneration) return;

    if (backendRunState === 'idle' || backendRunState === 'parked') {
      if (!manual && this.controller.lastLocalSendAt > 0 && Date.now() - this.controller.lastLocalSendAt < this.localSendGraceMs) return;
      this.controller.reconcileIdleFromBackend(settlementCutoff, this.tabId);
      return;
    }
    if (backendRunState === 'running' && !this.controller.isRunning.value) {
      this.controller.restoreActiveRun();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('sulla:chat-running', {
          detail: { tabId: this.tabId, running: true },
        }));
      }
    }
  }

  private clearStalledInterval(): void {
    if (this.stalledInterval === null) return;
    clearInterval(this.stalledInterval);
    this.stalledInterval = null;
    this.stalledThreadId = null;
  }
}

export const CHAT_RUN_STATE_RECONCILER_KEY: InjectionKey<ChatRunStateReconciler> = Symbol('chat-run-state-reconciler');
