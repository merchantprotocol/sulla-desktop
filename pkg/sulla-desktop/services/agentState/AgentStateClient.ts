// SPDX-License-Identifier: GPL-2.0-or-later
import { readonly, shallowRef, type ShallowRef } from 'vue';

import { AGENT_STATE_CHANGED_EVENT, AGENT_STATE_SNAPSHOT_CHANNEL, type AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import { AgentStateSnapshotRevisionOrder } from './AgentStateSnapshotRevisionOrder';
import { WakeGapDetector, type WakeClock } from './WakeGapDetector';

export interface AgentStateTransport {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, snapshot: AgentStateSnapshot) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, snapshot: AgentStateSnapshot) => void): unknown;
  send?(channel: string, ...args: unknown[]): void;
}
export interface AgentStateWindow {
  document: { visibilityState: string; addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void };
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  setInterval(handler: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

/** Main-process notification sent to every window after the machine wakes. */
export const SYSTEM_RESUMED_EVENT = 'system-resumed';

/**
 * A snapshot consumers must read as history rather than news. It is published
 * before the snapshot itself so transient streams (status floats, chart blinks)
 * can rebaseline without replaying what happened while the machine slept.
 */
export interface AgentStateBaselineMarker {
  readonly sequence: number;
  readonly snapshot: AgentStateSnapshot;
}

const EMPTY: AgentStateSnapshot = { version: -1, generatedAt: new Date(0).toISOString(), rows: [] };

export class AgentStateClient {
  private readonly state = shallowRef<AgentStateSnapshot>(EMPTY);
  private readonly loadError = shallowRef('');
  private timer:     ReturnType<typeof setInterval> | null = null;
  private resyncInFlight?: Promise<void>;
  private resumeInFlight?: Promise<void>;
  private baselineSequence = 0;
  private started = false;
  private readonly baselineMarker = shallowRef<AgentStateBaselineMarker | null>(null);
  /** Latest wake baseline; null until the first wake in this window. */
  readonly baseline: Readonly<ShallowRef<AgentStateBaselineMarker | null>> = readonly(this.baselineMarker) as Readonly<ShallowRef<AgentStateBaselineMarker | null>>;
  readonly snapshot: Readonly<ShallowRef<AgentStateSnapshot>> = readonly(this.state) as Readonly<ShallowRef<AgentStateSnapshot>>;
  readonly error: Readonly<ShallowRef<string>> = readonly(this.loadError) as Readonly<ShallowRef<string>>;

  /**
   * Extra time past the resync interval before a missed tick counts as a wake.
   * Chromium's intensive throttling can hold a hidden page's minute timer up to
   * one more minute, so the slack sits above that to avoid false wakes.
   */
  static readonly wakeSlackMs = 75_000;
  private readonly wakeGap: WakeGapDetector;
  private readonly wakeWindowMs: number;
  /** When this renderer last detected a wake itself (timer gap); null if never. */
  private localWakeAt: number | null = null;

  constructor(
    private readonly transport: AgentStateTransport,
    private readonly host: AgentStateWindow,
    private readonly intervalMs = 60_000,
    private readonly clock: WakeClock = Date,
    wakeSlackMs = AgentStateClient.wakeSlackMs,
  ) {
    this.wakeWindowMs = intervalMs + wakeSlackMs;
    this.wakeGap = new WakeGapDetector(clock, this.wakeWindowMs);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.transport.on(AGENT_STATE_CHANGED_EVENT, this.onSnapshot);
    this.transport.on(SYSTEM_RESUMED_EVENT, this.onResumed);
    this.host.addEventListener('focus', this.onReconnect);
    this.host.addEventListener('online', this.onReconnect);
    this.host.document.addEventListener('visibilitychange', this.onVisibility);
    this.timer = this.host.setInterval(this.onReconnect, this.intervalMs);
    this.wakeGap.reset();
    await this.resync();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.transport.removeListener(AGENT_STATE_CHANGED_EVENT, this.onSnapshot);
    this.transport.removeListener(SYSTEM_RESUMED_EVENT, this.onResumed);
    this.host.removeEventListener('focus', this.onReconnect);
    this.host.removeEventListener('online', this.onReconnect);
    this.host.document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) this.host.clearInterval(this.timer);
    this.timer = null;
  }

  apply(snapshot: AgentStateSnapshot): boolean {
    if (!snapshot || AgentStateSnapshotRevisionOrder.compare(snapshot, this.state.value) <= 0) return false;
    // While a wake resync runs, every snapshot that lands (pushed or loaded) is history.
    if (this.resumeInFlight) this.markBaseline(snapshot);
    this.state.value = snapshot;
    return true;
  }

  /**
   * One coalesced resync after the machine wakes. The current snapshot is marked
   * as a baseline immediately, then replaced by the loaded one; neither emits
   * transient events downstream.
   */
  async resyncAfterResume(): Promise<void> {
    if (this.resumeInFlight) return this.resumeInFlight;
    this.markBaseline(this.state.value);
    const pending = this.loadSnapshot().finally(() => {
      if (this.resumeInFlight === pending) this.resumeInFlight = undefined;
    });
    this.resumeInFlight = pending;
    return pending;
  }

  async resync(): Promise<void> {
    if (this.resyncInFlight) return this.resyncInFlight;
    const pending = this.loadSnapshot().finally(() => {
      if (this.resyncInFlight === pending) this.resyncInFlight = undefined;
    });
    this.resyncInFlight = pending;
    return pending;
  }

  private async loadSnapshot(): Promise<void> {
    try {
      const snapshot = await this.transport.invoke(AGENT_STATE_SNAPSHOT_CHANNEL) as AgentStateSnapshot;
      this.apply(snapshot);
      this.loadError.value = '';
    } catch (error) {
      this.loadError.value = error instanceof Error ? error.message : String(error);
      this.transport.send?.('debug:report', 'live-agents:snapshot', { message: this.loadError.value, stack: error instanceof Error ? error.stack : '' });
    }
  }

  private markBaseline(snapshot: AgentStateSnapshot): void {
    this.baselineMarker.value = { sequence: ++this.baselineSequence, snapshot };
  }

  /**
   * Every entry point checks for a local wake first. On wake the overdue
   * interval, focus, online, visibilitychange or a pushed snapshot can all run
   * before the main process's 'system-resumed' IPC; whichever runs first starts
   * the wake resync, so sleep-time work is read as history in any order.
   */
  private wokeUp(): boolean {
    if (!this.wakeGap.observe()) return false;
    this.localWakeAt = this.clock.now();
    void this.resyncAfterResume();
    return true;
  }

  /** True when this renderer already started (or finished) a resync for the current wake. */
  private wakeAlreadyHandled(): boolean {
    if (this.resumeInFlight) return true;
    if (this.localWakeAt === null) return false;

    return this.clock.now() - this.localWakeAt <= this.wakeWindowMs;
  }

  private readonly onResumed = (): void => {
    // Keep a later overdue tick from starting a second baseline for this wake.
    this.wakeGap.reset();
    // A local timer-gap wake already published this wake's baseline; the IPC is a duplicate.
    if (this.wakeAlreadyHandled()) return;
    void this.resyncAfterResume();
  };

  private readonly onSnapshot = (_event: unknown, snapshot: AgentStateSnapshot): void => {
    // After a local wake, resumeInFlight is already set, so apply() marks this push as a baseline.
    this.wokeUp();
    this.apply(snapshot);
  };

  private readonly onReconnect = (): void => {
    if (this.wokeUp()) return;
    if (this.host.document.visibilityState === 'visible') void this.resync();
  };

  private readonly onVisibility = (): void => {
    if (this.wokeUp()) return;
    if (this.host.document.visibilityState === 'visible') void this.resync();
  };
}
