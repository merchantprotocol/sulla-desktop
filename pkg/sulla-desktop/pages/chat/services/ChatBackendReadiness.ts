// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, ref, type ComputedRef, type InjectionKey, type Ref } from 'vue';

import { READY_STATES } from '@pkg/pages/agent/StartupProgressController';
import type { StartupProgressSnapshot } from '@pkg/utils/startupProgress';

/** Why the chat cannot send yet; null once the backend is ready. */
export type ChatBackendWaitReason = 'starting' | 'vault' | 'failed' | null;

/** A failed startup, worded the same way StartupProgressPanel shows it. */
export interface ChatBackendFailure {
  /** snapshot.error, or the panel's "Some parts did not start." when only steps failed. */
  title:   string;
  /** One "Label: message" line per snapshot.failures entry. */
  details: string[];
  /** The panel's hint: what restarting Sulla does. */
  hint:    string;
}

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
 * Tells the chat whether the backend can take a message yet, and why not.
 *
 * Mirrors StartupProgressController.isSystemReady: the lifecycle manager reports
 * ready AND the k8s backend is in a READY_STATES state. The chat tab host never
 * starts the shell's StartupProgressController, so this class owns its own copy of
 * that check. It runs synchronously once at construction (an already-running app
 * never shows the starting strip, not even for a frame). After that it is driven by
 * the 'k8s-check-state', 'startup-progress' and 'sulla-main-started' events, plus a
 * slow fallback every 2 s that asks for the startup snapshot over invoke (async, so
 * the chat renderer never blocks on main during boot).
 *
 * The sync 'k8s-state' / 'lifecycle:status' pair is only reached once a snapshot
 * says startup finished (to confirm), or when main has no 'startup-progress'
 * handler: neither channel has an ipcMain.handle, so there is no async form.
 *
 * Snapshots also separate a locked vault from an ordinary boot, and carry the
 * startup error and failures. The restored chat covers the shell's
 * StartupProgressPanel, so the chat must surface those itself ('failed').
 */
export class ChatBackendReadiness {
  static readonly POLL_MS = 2000;
  /** Same wording as StartupProgressModel.onBackendState for a k8s ERROR. */
  static readonly BACKEND_ERROR = 'Sulla hit a problem while starting.';

  readonly ready: Ref<boolean>;
  private readonly waitingOnUnlock = ref(false);
  /** The startup failure to show; null while startup is healthy or once ready. */
  readonly failure = ref<ChatBackendFailure | null>(null);
  readonly reason: ComputedRef<ChatBackendWaitReason>;
  /** Human-readable line for the strip and the Send tooltip; empty when ready. */
  readonly message: ComputedRef<string>;
  /** Second line for the strip when startup failed; empty otherwise. */
  readonly hint: ComputedRef<string>;

  private pollHandle: unknown = null;
  private snapshotInFlight = false;
  private disposed = false;

  constructor(
    private readonly ipc: ChatBackendReadinessIpc,
    private readonly timers: ChatBackendReadinessTimers = globalThis as unknown as ChatBackendReadinessTimers,
  ) {
    this.ready = ref(this.isSystemReady());
    this.reason = computed(() => {
      if (this.ready.value) return null;
      if (this.failure.value) return 'failed';

      return this.waitingOnUnlock.value ? 'vault' : 'starting';
    });
    this.message = computed(() => ChatBackendReadiness.messageFor(this.reason.value, this.failure.value));
    this.hint = computed(() => this.reason.value === 'failed' ? this.failure.value?.hint ?? '' : '');

    this.ipc.on('k8s-check-state', this.onBackendState);
    this.ipc.on('sulla-main-started', this.onMainStarted);
    this.ipc.on('startup-progress', this.onStartupProgress);

    if (!this.ready.value) {
      this.startPolling();
      this.pollSnapshot();
    }
  }

  static messageFor(reason: ChatBackendWaitReason, failure: ChatBackendFailure | null = null): string {
    if (reason === 'failed') return [failure?.title ?? ChatBackendReadiness.BACKEND_ERROR, ...failure?.details ?? []].join(' ');
    if (reason === 'vault') return 'Waiting for the vault to unlock…';
    if (reason === 'starting') return 'Sulla is starting… your chat will be ready in a moment';

    return '';
  }

  /** The same failure StartupProgressPanel renders, or null when the snapshot has none. */
  static failureFrom(snapshot: StartupProgressSnapshot | undefined): ChatBackendFailure | null {
    const failures = snapshot?.failures ?? [];

    if (!snapshot?.error && failures.length === 0) return null;

    return {
      title:   snapshot?.error || 'Some parts did not start.',
      details: failures.map(f => `${ f.label }: ${ f.message }`),
      hint:    snapshot?.error
        ? 'Restarting Sulla runs startup again. The logs have the details.'
        : 'Sulla keeps starting without them. Restarting Sulla tries them again.',
    };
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
    if (this.disposed || this.ready.value) return;
    if (this.isSystemReady()) this.markReady();
  }

  private markReady(): void {
    this.ready.value = true;
    this.waitingOnUnlock.value = false;
    this.failure.value = null;
    this.stopPolling();
  }

  private rearm(): void {
    if (this.disposed) return;
    this.ready.value = false;
    this.failure.value = null;
    this.startPolling();
  }

  private startPolling(): void {
    if (this.pollHandle !== null || this.disposed) return;
    this.pollHandle = this.timers.setInterval(() => this.pollSnapshot(), ChatBackendReadiness.POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollHandle === null) return;
    this.timers.clearInterval(this.pollHandle);
    this.pollHandle = null;
  }

  /** The slow fallback: one async snapshot request at a time, never a sync call while booting. */
  private pollSnapshot(): void {
    if (this.disposed || this.ready.value || this.snapshotInFlight) return;
    this.snapshotInFlight = true;
    void this.ipc.invoke('startup-progress')
      .then(snapshot => this.onSnapshot(snapshot as StartupProgressSnapshot | undefined))
      // An older main without the handler: fall back to the sync pair, every 2 s at most.
      .catch(() => this.check())
      .finally(() => { this.snapshotInFlight = false });
  }

  private onSnapshot(snapshot: StartupProgressSnapshot | undefined): void {
    this.applySnapshot(snapshot);
    // The snapshot's ready is the same rule (STARTED/DISABLED + lifecycle done); confirm it once.
    if (!snapshot || snapshot.ready) this.check();
  }

  private applySnapshot(snapshot: StartupProgressSnapshot | undefined): void {
    if (this.disposed || this.ready.value || !snapshot) return;
    this.waitingOnUnlock.value = !!snapshot.services?.some(service => service.status === 'waiting-on-unlock');
    this.failure.value = ChatBackendReadiness.failureFrom(snapshot);
  }

  private readonly onBackendState = (_event: unknown, state: unknown): void => {
    const stateStr = String(state);

    if (READY_STATES.has(stateStr)) {
      this.check();
    } else if (stateStr === 'STARTING' || stateStr === 'STOPPING') {
      this.rearm();
    } else if (stateStr === 'ERROR' && !this.ready.value && !this.disposed) {
      // The snapshot that follows carries the step that failed; until then say what we know.
      this.failure.value ??= {
        title:   ChatBackendReadiness.BACKEND_ERROR,
        details: [],
        hint:    'Restarting Sulla runs startup again. The logs have the details.',
      };
    }
  };

  private readonly onMainStarted = (): void => this.rearm();

  private readonly onStartupProgress = (_event: unknown, snapshot: StartupProgressSnapshot): void => this.onSnapshot(snapshot);
}

export const CHAT_BACKEND_READINESS_KEY: InjectionKey<ChatBackendReadiness> = Symbol('chat-backend-readiness');
