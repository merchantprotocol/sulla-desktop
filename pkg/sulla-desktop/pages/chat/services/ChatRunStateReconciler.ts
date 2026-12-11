// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref, watch, type InjectionKey, type Ref, type WatchStopHandle } from 'vue';

import type { ChatController } from '../controller/ChatController';

export interface ChatRunStateIpc {
  invoke(channel: 'chat:run-state', scope: string, backendThreadId: string): Promise<unknown>;
}

type ReconciledChatController = Pick<ChatController,
  'thread' | 'remoteRunning' | 'runGeneration' | 'isRunning' | 'restoreActiveRun' | 'reconcileIdleFromBackend'>;

/** Thread-scoped authority check for local run UI, guarded against stale renderer responses. */
export class ChatRunStateReconciler {
  static readonly RECHECK_INTERVAL_MS = 15_000;

  readonly checking: Ref<boolean> = ref(false);

  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly stopThreadWatch: WatchStopHandle;
  private stalledInterval: ReturnType<typeof setInterval> | null = null;
  private stalledThreadId: string | null = null;
  private disposed = false;

  constructor(
    private readonly controller: ReconciledChatController,
    private readonly ipc: ChatRunStateIpc,
    private readonly tabId?: string,
    private readonly recheckIntervalMs = ChatRunStateReconciler.RECHECK_INTERVAL_MS,
  ) {
    this.stopThreadWatch = watch(() => controller.thread.value.id, () => this.setStalled(false), { flush: 'sync' });
  }

  /** One check at a time per backend thread; rapid UI clicks share the same promise. */
  checkNow(): Promise<void> {
    if (this.disposed || this.controller.remoteRunning.value) return Promise.resolve();
    const threadId = this.controller.thread.value.id;
    const backendThreadId = this.controller.thread.value.backendThreadId;
    if (!backendThreadId) return Promise.resolve();

    const existing = this.inFlight.get(backendThreadId);
    if (existing) return existing;

    const runGeneration = this.controller.runGeneration;
    const settlementCutoff = Date.now();
    const pending = this.reconcile(threadId, backendThreadId, runGeneration, settlementCutoff);
    const tracked = pending.finally(() => {
      if (this.inFlight.get(backendThreadId) === tracked) this.inFlight.delete(backendThreadId);
      this.checking.value = this.inFlight.size > 0;
    });
    this.inFlight.set(backendThreadId, tracked);
    this.checking.value = true;
    return tracked;
  }

  /** Start or stop the periodic status check while this transcript is visibly stalled. */
  setStalled(stalled: boolean): void {
    if (this.disposed) return;
    if (!stalled) {
      this.clearStalledInterval();
      return;
    }
    if (this.stalledInterval !== null) return;
    this.stalledThreadId = this.controller.thread.value.id;
    this.stalledInterval = setInterval(() => {
      if (this.disposed || this.controller.thread.value.id !== this.stalledThreadId) {
        this.setStalled(false);
        return;
      }
      if (!this.controller.remoteRunning.value) this.checkNow();
    }, this.recheckIntervalMs);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearStalledInterval();
    this.stopThreadWatch();
    this.checking.value = false;
  }

  private async reconcile(threadId: string, backendThreadId: string, runGeneration: number, settlementCutoff: number): Promise<void> {
    let running: unknown;
    try {
      running = await this.ipc.invoke('chat:run-state', 'sulla-desktop', backendThreadId);
    } catch {
      return;
    }
    if (this.disposed || this.controller.thread.value.id !== threadId ||
      this.controller.thread.value.backendThreadId !== backendThreadId ||
      this.controller.remoteRunning.value || this.controller.runGeneration !== runGeneration) return;

    if (running === false) {
      this.controller.reconcileIdleFromBackend(settlementCutoff, this.tabId);
      return;
    }
    if (running === true && !this.controller.isRunning.value) {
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
