// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The Capsule composer's breathing glow (approved mockup: chat-composer-ui-directions.html,
// option "2 · Capsule"). This class only decides WHAT the glow shows; Composer.vue turns
// the state into classes on .composer-capsule and composer-field CSS animates opacity and
// transform of the pre-painted .composer-halo layers.
//
// Activity level changes the opacity above a .72 active-run floor:
//   0 → .72 · 1-3 → .76 · 4-7 → .80 · >7 → .84 · long tool call ("deep") → .72 · streaming → .76
// Pulses: an action "hits" (220 ms), a sub-agent check-in is "soft" (280 ms), each streamed
// token batch "ticks" (110 ms, at most every 230 ms). When the run idles, pulses clear immediately.

import { reactive, readonly } from 'vue';
import type { AgentRowState } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { ChatStallTraceIndicator, ChatStallTraceSource } from '@pkg/agent/services/ChatStallTraceRecorder';

export type ComposerGlowPulse = 'hit' | 'soft' | 'tick';

export interface ComposerGlowState {
  /** A run is active: the glow sits at its activity level. Off fades it out. */
  active:    boolean;
  /** 0-3, from the number of actions in the last 6 seconds (level 0 is the active-run floor). */
  level:     0 | 1 | 2 | 3;
  streaming: boolean;
  /** A single tool call has been running for a while. */
  deep:      boolean;
  /** Active but nothing has happened for a long time: the amber glow replaces the primary one. */
  stalled:   boolean;
  /** Window or tab hidden: nothing pulses and the timers stop. */
  paused:    boolean;
  pulses:    Record<ComposerGlowPulse, boolean>;
}

/** Timer seam so the glow can be driven by a fake clock. */
export interface ComposerGlowClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface ComposerGlowStallTransition {
  indicator: ChatStallTraceIndicator;
  transition: 'entered' | 'cleared';
  activitySource: ChatStallTraceSource;
  source: ChatStallTraceSource;
  quietMs: number;
  lastActivityAt: number;
  at: number;
}

export const browserGlowClock: ComposerGlowClock = {
  now:           () => Date.now(),
  setTimeout:    (fn, ms) => setTimeout(fn, ms),
  clearTimeout:  handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval:   (fn, ms) => setInterval(fn, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

export class ComposerGlow {
  static isRunning(rootIsRunning: boolean, agents: readonly { state: AgentRowState }[]): boolean {
    return rootIsRunning || agents.some(agent => agent.state === 'working');
  }

  static resolveColor(primaryColor: string | null | undefined, accent: string): string {
    return primaryColor?.trim() || `var(--primary-color-override, ${ accent })`;
  }

  /** Half of one breath (CSS runs it `alternate`): a breath every 4.4 s while Sulla works, 7.6 s while only its agents do. */
  static readonly breathHalfMs: Readonly<{ root: number; agents: number }> = { root: 2_200, agents: 3_800 };

  /** CSS duration for one direction of the breath. */
  static breathDuration(rootTurn: boolean): string {
    return `${ (rootTurn ? ComposerGlow.breathHalfMs.root : ComposerGlow.breathHalfMs.agents) / 1_000 }s`;
  }

  static readonly windowMs = 6_000;
  static readonly deepAfterMs = 2_500;
  static readonly stalledAfterMs = 90_000;
  static readonly streamTickMs = 230;
  static readonly streamIdleMs = 900;
  static readonly pulseMs: Readonly<Record<ComposerGlowPulse, number>> = { hit: 220, soft: 280, tick: 110 };

  private readonly mutable: ComposerGlowState = reactive({
    active: false, level: 0, streaming: false, deep: false, stalled: false, paused: false,
    pulses: { hit: false, soft: false, tick: false },
  }) as ComposerGlowState;

  readonly state = readonly(this.mutable) as Readonly<ComposerGlowState>;

  private hits: number[] = [];
  private lastEventAt = 0;
  private lastTickAt = 0;
  private readonly runningTools = new Map<string, number>();
  private readonly pulseTimers = new Map<ComposerGlowPulse, unknown>();
  private streamTimer: unknown = null;
  private ticker: unknown = null;
  private lastEventSource: ChatStallTraceSource = 'unknown';
  private reportedStalled = false;

  constructor(
    private readonly clock: ComposerGlowClock = browserGlowClock,
    private readonly onStallTransition?: (transition: ComposerGlowStallTransition) => void,
  ) {}

  /** Run started or ended. Idle clears all activity immediately; CSS handles the short fade. */
  setActive(active: boolean): void {
    if (this.mutable.active === active) return;
    this.mutable.active = active;
    if (active) {
      this.hits = [];
      this.lastEventAt = this.clock.now();
      this.lastEventSource = 'root_turn';
    } else {
      this.reset();
      this.clearPulses();
    }
    this.syncTicker();
    this.recompute();
  }

  /** The halo breathes only while a run is active and the window is visible. */
  get breathing(): boolean {
    return this.mutable.active && !this.mutable.paused;
  }

  setPaused(paused: boolean): void {
    if (this.mutable.paused === paused) return;
    this.mutable.paused = paused;
    if (paused) this.clearPulses();
    this.syncTicker();
    this.recompute();
  }

  /** A model action: a tool call or a primary-agent step. */
  action(): void {
    if (!this.mutable.active) return;
    this.touch(true, 'root_turn');
    this.flash('hit');
  }

  /** A sub-agent check-in: counts as activity, pulses softer. */
  checkIn(): void {
    if (!this.mutable.active) return;
    this.touch(true, 'agent_activity');
    this.flash('soft');
  }

  toolStarted(id: string): void {
    if (!this.mutable.active) return;
    this.runningTools.set(id, this.clock.now());
    this.touch(true, 'tool_start');
    this.flash('hit');
  }

  toolFinished(id: string): void {
    const startedAt = this.runningTools.get(id);
    if (startedAt === undefined) { this.action(); return; }
    this.runningTools.delete(id);
    // Every result is a status-line event and gets the same hit as its start.
    this.touch(true, 'tool_result');
    this.flash('hit');
  }

  /** One streamed batch of reply text. Throttled to the mockup's ~230 ms cadence. */
  streamed(): void {
    if (!this.mutable.active) return;
    this.touch(false, 'stream');
    this.mutable.streaming = true;
    if (this.streamTimer !== null) this.clock.clearTimeout(this.streamTimer);
    this.streamTimer = this.clock.setTimeout(() => {
      this.streamTimer = null;
      this.mutable.streaming = false;
    }, ComposerGlow.streamIdleMs);
    const now = this.clock.now();
    if (now - this.lastTickAt < ComposerGlow.streamTickMs) return;
    this.lastTickAt = now;
    this.flash('tick');
  }

  /** Streaming phase from the run state machine, when the backend reports it. */
  setStreaming(on: boolean): void {
    if (!this.mutable.active && on) return;
    if (this.streamTimer !== null) { this.clock.clearTimeout(this.streamTimer); this.streamTimer = null }
    this.mutable.streaming = on;
    if (on) this.touch(false, 'stream');
  }

  dispose(): void {
    this.reset();
    this.clearPulses();
    if (this.ticker !== null) this.clock.clearInterval(this.ticker);
    this.ticker = null;
  }

  private touch(countsAsAction: boolean, source: ChatStallTraceSource): void {
    const now = this.clock.now();
    this.lastEventAt = now;
    this.lastEventSource = source;
    if (countsAsAction) this.hits.push(now);
    this.recompute();
  }

  private recompute(): void {
    const now = this.clock.now();
    this.hits = this.hits.filter(at => now - at < ComposerGlow.windowMs);
    const n = this.hits.length;
    this.mutable.level = !this.mutable.active ? 0 : n > 7 ? 3 : n > 3 ? 2 : n > 0 ? 1 : 0;
    let oldestTool = Number.POSITIVE_INFINITY;
    for (const at of this.runningTools.values()) oldestTool = Math.min(oldestTool, at);
    this.mutable.deep = this.mutable.active && now - oldestTool >= ComposerGlow.deepAfterMs;
    // Waiting on a long tool or writing a reply is not a stall.
    const stalled = this.mutable.active && !this.mutable.deep && !this.mutable.streaming
      && now - this.lastEventAt >= ComposerGlow.stalledAfterMs;
    if (this.reportedStalled !== stalled) {
      this.reportedStalled = stalled;
      const lastActivityAt = this.lastEventAt || now;
      try {
        this.onStallTransition?.({
          indicator: 'glow', transition: stalled ? 'entered' : 'cleared',
          activitySource: this.lastEventSource,
          source: stalled ? 'timer' : this.lastEventSource,
          quietMs: Math.max(0, now - lastActivityAt), lastActivityAt, at: now,
        });
      } catch { /* diagnostics must never change glow behavior */ }
    }
    this.mutable.stalled = stalled;
  }

  private flash(pulse: ComposerGlowPulse): void {
    if (this.mutable.paused) return;
    const pending = this.pulseTimers.get(pulse);
    if (pending !== undefined) this.clock.clearTimeout(pending);
    this.mutable.pulses[pulse] = true;
    this.pulseTimers.set(pulse, this.clock.setTimeout(() => {
      this.pulseTimers.delete(pulse);
      this.mutable.pulses[pulse] = false;
    }, ComposerGlow.pulseMs[pulse]));
  }

  private clearPulses(): void {
    for (const [pulse, handle] of this.pulseTimers) {
      this.clock.clearTimeout(handle);
      this.mutable.pulses[pulse] = false;
    }
    this.pulseTimers.clear();
  }

  private reset(): void {
    this.hits = [];
    this.runningTools.clear();
    if (this.streamTimer !== null) this.clock.clearTimeout(this.streamTimer);
    this.streamTimer = null;
    this.mutable.streaming = false;
    this.mutable.deep = false;
    this.mutable.stalled = false;
  }

  /** Level decay, deep and stall detection need a 1 s heartbeat, only while visible and running. */
  private syncTicker(): void {
    const want = this.mutable.active && !this.mutable.paused;
    if (want && this.ticker === null) {
      this.ticker = this.clock.setInterval(() => this.recompute(), 1_000);
    } else if (!want && this.ticker !== null) {
      this.clock.clearInterval(this.ticker);
      this.ticker = null;
    }
  }
}
