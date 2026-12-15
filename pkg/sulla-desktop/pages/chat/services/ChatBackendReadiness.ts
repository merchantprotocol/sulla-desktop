// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, ref, type ComputedRef, type InjectionKey, type Ref } from 'vue';

import { READY_STATES } from '@pkg/pages/agent/StartupProgressController';
import type { StartupProgressSnapshot } from '@pkg/utils/startupProgress';

/** Why the chat cannot send yet; null once the backend is ready. */
export type ChatBackendWaitReason = 'starting' | 'vault' | null;

/** The IPC surface readiness needs. Injected so the state runs without Electron. */
export interface ChatBackendReadinessIpc {
  sendSync(channel: string, ...args: unknown[]): unknown;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (...args: any[]) => void): unknown;
  removeListener(channel: string, listener: (...args: any[]) => void): unknown;
}

/** Timer seam so tests can drive polling without real time. */
export interface ChatBackendReadinessTimers {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * Tells the chat whether the backend can take a message yet.
 *
 * Mirrors StartupProgressController.isSystemReady: the lifecycle manager reports
 * ready AND the k8s backend is in a READY_STATES state. The chat tab host never
 * starts the shell's StartupProgressController, so this class owns its own copy of
 * that check: once synchronously at construction (an already-running app never
 * shows the starting strip, not even for a frame), then every 500 ms until ready,
 * re-arming when the backend restarts. 'startup-progress' snapshots separate a
 * locked vault from an ordinary boot.
 */
export class ChatBackendReadiness {
  static readonly POLL_MS = 500;

  readonly ready: Ref<boolean>;
  private readonly waitingOnUnlock = ref(false);
  readonly reason: ComputedRef<ChatBackendWaitReason>;
  /** Human-readable line for the strip and the Send tooltip; empty when ready. */
  readonly message: ComputedRef<string>;

  private pollHandle: unknown = null;
  private disposed = false;

  constructor(
    private readonly ipc: ChatBackendReadinessIpc,
    private readonly timers: ChatBackendReadinessTimers = globalThis as unknown as ChatBackendReadinessTimers,
  ) {
    this.ready = ref(this.isSystemReady());
    this.reason = computed(() => this.ready.value ? null : this.waitingOnUnlock.value ? 'vault' : 'starting');
    this.message = computed(() => ChatBackendReadiness.messageFor(this.reason.value));

    this.ipc.on('k8s-check-state', this.onBackendState);
    this.ipc.on('sulla-main-started', this.onMainStarted);
    this.ipc.on('startup-progress', this.onStartupProgress);

    if (!this.ready.value) {
      this.startPolling();
      void this.ipc.invoke('startup-progress')
        .then(snapshot => this.applySnapshot(snapshot as StartupProgressSnapshot))
        .catch(() => undefined);
    }
  }

  static messageFor(reason: ChatBackendWaitReason): string {
    if (reason === 'vault') return 'Waiting for the vault to unlock…';
    if (reason === 'starting') return 'Sulla is starting… your chat will be ready in a moment';

    return '';
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ipc.removeListener('k8s-check-state', this.onBackendState);
    this.ipc.removeListener('sulla-main-started', this.onMainStarted);
    this.ipc.removeListener('startup-progress', this.onStartupProgress);
    this.stopPolling();
  }

  /** Both sources of truth, same as StartupProgressController.isSystemReady. */
  private isSystemReady(): boolean {
    let backendState = 'UNKNOWN';
    let lifecycleReady = false;

    try {
      backendState = String(this.ipc.sendSync('k8s-state'));
    } catch { /* main not answering yet: not ready */ }
    try {
      lifecycleReady = (this.ipc.sendSync('lifecycle:status') as { ready?: boolean } | undefined)?.ready === true;
    } catch { /* main not answering yet: not ready */ }

    return READY_STATES.has(backendState) && lifecycleReady;
  }

  private check(): void {
    if (this.disposed) return;
    if (this.isSystemReady()) this.markReady();
  }

  private markReady(): void {
    this.ready.value = true;
    this.waitingOnUnlock.value = false;
    this.stopPolling();
  }

  private rearm(): void {
    if (this.disposed) return;
    this.ready.value = false;
    this.startPolling();
  }

  private startPolling(): void {
    if (this.pollHandle !== null || this.disposed) return;
    this.pollHandle = this.timers.setInterval(() => this.check(), ChatBackendReadiness.POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollHandle === null) return;
    this.timers.clearInterval(this.pollHandle);
    this.pollHandle = null;
  }

  private applySnapshot(snapshot: StartupProgressSnapshot | undefined): void {
    if (this.disposed || this.ready.value) return;
    this.waitingOnUnlock.value = !!snapshot?.services?.some(service => service.status === 'waiting-on-unlock');
  }

  private readonly onBackendState = (_event: unknown, state: unknown): void => {
    const stateStr = String(state);

    if (READY_STATES.has(stateStr)) {
      this.check();
    } else if (stateStr === 'STARTING' || stateStr === 'STOPPING') {
      this.rearm();
    }
  };

  private readonly onMainStarted = (): void => this.rearm();

  private readonly onStartupProgress = (_event: unknown, snapshot: StartupProgressSnapshot): void => this.applySnapshot(snapshot);
}

export const CHAT_BACKEND_READINESS_KEY: InjectionKey<ChatBackendReadiness> = Symbol('chat-backend-readiness');
