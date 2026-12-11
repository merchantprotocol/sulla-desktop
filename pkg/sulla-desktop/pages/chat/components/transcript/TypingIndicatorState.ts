// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { reactive, readonly } from 'vue';

import type { AgentRowState } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { Message } from '../../models/Message';
import { isRunning, type RunState } from '../../models/RunState';
import { asMessageId } from '../../types/chat';
import type { ChatStallTraceIndicator, ChatStallTraceSource } from '@pkg/agent/services/ChatStallTraceRecorder';

export type TypingIndicatorKind = 'hidden' | 'running' | 'streaming' | 'tool' | 'parked' | 'stalled' | 'error' | 'stopped';
export type TypingIndicatorStalledPhase = 'tool' | 'thinking' | 'streaming' | 'remote' | null;

export interface TypingIndicatorAgent {
  readonly key: string;
  readonly initials: string;
  readonly name: string;
  readonly state: AgentRowState;
  /** Last source event included in the agent projection, used to reset stall timing. */
  readonly activityKey: string;
}

export interface TypingIndicatorInput {
  readonly runState: RunState;
  /** Active tool projected from either the run phase or the latest running tool card. */
  readonly activeToolName?: string | null;
  /** A remote/mobile-driven run is live; it counts as running even though the local runState is idle. */
  readonly remoteRunning?: boolean;
  readonly agents: readonly TypingIndicatorAgent[];
  /** A user message is still waiting for a response, as determined by waitingOn(). */
  readonly waiting: boolean;
  readonly assistantStreaming: boolean;
  /**
   * Whether live streaming text renders in the tail at the current reporting
   * level. Brief hides streaming and interim segments, so there the bubble
   * keeps the tail until a visible final reply lands.
   */
  readonly streamingTextVisible: boolean;
  /** A terminal assistant reply for the latest user turn is already in the transcript. */
  readonly finalReply: boolean;
  /** A final reply is visible while local UI state still says the root run is active. */
  readonly needsRunStateVerification?: boolean;
  readonly retryAvailable: boolean;
  /** Best event time from the root controller, transcript, or scoped agent projection. */
  readonly activityAt: number;
  /** Content-free ID of the user turn this UI state belongs to. */
  readonly clientRunId?: string;
  readonly activitySource?: ChatStallTraceSource;
  /** Changes only when a real run/token/agent event arrives. */
  readonly activityKey: string;
}

export interface TypingIndicatorSnapshot {
  kind: TypingIndicatorKind;
  /** Whether a tail row should render; streaming text already occupies that position. */
  shouldRender: boolean;
  /** Keep the legacy timer/Stop/Resend row only when no typing-indicator row replaces it. */
  waitingFallbackVisible: boolean;
  /** True only for the three-dot/tool bubble; parked and stopped/error are text rows. */
  bubbleVisible: boolean;
  toolName: string | null;
  agents: readonly TypingIndicatorAgent[];
  retryAvailable: boolean;
  errorMessage: string | null;
  /** Active phase that crossed its phase-specific quiet threshold. */
  stalledPhase: TypingIndicatorStalledPhase;
  /** Timestamp of the last real run/token/agent activity, or 0 when none is known. */
  lastActivityAt: number;
}

export interface TypingIndicatorClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TypingIndicatorStallTransition {
  indicator: ChatStallTraceIndicator;
  transition: 'entered' | 'cleared';
  clientRunId?: string;
  activitySource: ChatStallTraceSource;
  source: ChatStallTraceSource;
  quietMs: number;
  lastActivityAt: number;
  at: number;
}

export const browserTypingIndicatorClock: TypingIndicatorClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Derives the approved thread-tail indicator from live controller and scoped-agent state. */
export class TypingIndicatorState {
  /** Compatibility threshold retained for call-sites that need a single default. */
  static readonly stalledAfterMs = 60_000;
  /** A visible stream that has stopped advancing is stalled after one minute. */
  static readonly streamingStalledAfterMs = 60_000;
  /** Thinking and remote execution can legitimately spend longer between visible events. */
  static readonly thinkingStalledAfterMs = 120_000;
  /** Tool calls get the longest quiet window because some tools block on external work. */
  static readonly toolStalledAfterMs = 180_000;

  static formatQuietDuration(ms: number): string {
    const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    if (safeMs < 60_000) return `${Math.max(1, Math.floor(safeMs / 1_000))}s`;
    const totalMinutes = Math.floor(safeMs / 60_000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return hours ? `${hours}h${minutes ? ` ${minutes}m` : ''}` : `${totalMinutes}m`;
  }

  /** A reply closes the current turn only when it is last and the root run is terminal. */
  static hasTerminalReply(currentTurn: readonly Message[], runState: RunState): boolean {
    const lastMessage = currentTurn[currentTurn.length - 1];
    if (lastMessage?.kind !== 'sulla') return false;
    return runState.phase === 'idle' || runState.phase === 'error' || runState.phase === 'paused';
  }

  static timestamp(value: string | null | undefined): number {
    if (!value) return 0;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private readonly mutable: TypingIndicatorSnapshot = reactive({
    kind: 'hidden', shouldRender: false, waitingFallbackVisible: false, bubbleVisible: false, toolName: null,
    agents: [], retryAvailable: false, errorMessage: null, stalledPhase: null, lastActivityAt: 0,
  }) as TypingIndicatorSnapshot;
  readonly state = readonly(this.mutable) as Readonly<TypingIndicatorSnapshot>;

  private input: TypingIndicatorInput | null = null;
  private activityKey: string | null = null;
  private lastActivityAt = 0;
  private hasKnownActivity = false;
  private stallAnchorAt = 0;
  private stallTimer: unknown = null;
  private remoteRunSince: number | null = null;

  constructor(
    private readonly clock: TypingIndicatorClock = browserTypingIndicatorClock,
    private readonly onStallTransition?: (transition: TypingIndicatorStallTransition) => void,
  ) {}

  update(input: TypingIndicatorInput): void {
    if (input.activityKey !== this.activityKey) {
      const now = this.clock.now();
      const sourceAt = Number.isFinite(input.activityAt) && input.activityAt > 0 ? input.activityAt : 0;
      if (sourceAt > 0) {
        this.lastActivityAt = this.activityKey === null ? sourceAt : Math.max(sourceAt, now);
        this.hasKnownActivity = true;
        this.stallAnchorAt = this.lastActivityAt;
      } else if (this.activityKey === null) {
        this.lastActivityAt = 0;
        this.hasKnownActivity = false;
        this.stallAnchorAt = now;
      } else {
        this.stallAnchorAt = now;
        if (this.hasKnownActivity) this.lastActivityAt = now;
      }
      this.activityKey = input.activityKey;
    }
    if (input.remoteRunning) this.remoteRunSince ??= this.clock.now();
    else this.remoteRunSince = null;
    this.input = input;
    this.recompute();
  }

  dispose(): void {
    this.clearStallTimer();
    this.input = null;
  }

  private recompute(): void {
    this.clearStallTimer();
    const input = this.input;
    if (!input) { this.apply('hidden'); return }

    const run = this.runStateFor(input);
    const workingAgents = input.agents.filter(agent => agent.state === 'working');

    // A completed root turn suppresses its own tail state, but the bubble
    // remains useful when the root is idle and scoped agents still work.
    if (input.finalReply && !(run.phase === 'idle' && workingAgents.length)) {
      this.apply('hidden');
      return;
    }

    if (run.phase === 'error') {
      this.apply('error', { retryAvailable: input.retryAvailable, errorMessage: run.message });
      return;
    }
    if (run.phase === 'paused') {
      if (run.reason === 'user') { this.apply('stopped'); return }
      this.apply('error', {
        retryAvailable: input.retryAvailable,
        errorMessage: run.reason === 'limit' ? 'The run reached its step limit.' : 'The run stopped unexpectedly.',
      });
      return;
    }

    if (run.phase === 'idle') {
      if (workingAgents.length) this.apply('parked', { agents: workingAgents });
      else this.apply('hidden');
      return;
    }
    if (run.phase === 'awaiting_approval') { this.apply('hidden'); return }

    const activeTool = this.activeToolFor(run, input);
    const stalled = this.clock.now() - this.stallAnchorAt >= this.thresholdFor(run, input);
    if (stalled) {
      if (workingAgents.length) {
        this.apply('parked', { agents: workingAgents });
        return;
      }
      this.apply('stalled', {
        toolName: activeTool,
        stalledPhase: this.stalledPhaseFor(run, input),
        retryAvailable: !input.remoteRunning && input.retryAvailable,
      });
      return;
    }
    this.scheduleStallCheck();

    if (activeTool) {
      this.apply('tool', { toolName: activeTool });
      return;
    }
    const streaming = run.phase === 'streaming' || input.assistantStreaming;
    if (streaming && input.streamingTextVisible) { this.apply('streaming'); return }
    this.apply('running');
  }

  private scheduleStallCheck(): void {
    const input = this.input;
    if (!input || !this.isStallable(this.runStateFor(input))) return;
    const remaining = this.stallAnchorAt + this.thresholdFor(this.runStateFor(input), input) - this.clock.now();
    if (remaining <= 0) return;
    this.stallTimer = this.clock.setTimeout(() => {
      this.stallTimer = null;
      this.recompute();
    }, remaining);
  }

  private clearStallTimer(): void {
    if (this.stallTimer === null) return;
    this.clock.clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  /** A live remote run reads as thinking unless the local controller already reports a running phase. */
  private runStateFor(input: TypingIndicatorInput): RunState {
    if (!input.remoteRunning || isRunning(input.runState)) return input.runState;
    return { phase: 'thinking', startedAt: this.remoteRunSince ?? this.clock.now(), messageId: asMessageId('remote-run') };
  }

  private isStallable(run: RunState): boolean {
    return run.phase === 'thinking' || run.phase === 'tool' || run.phase === 'streaming';
  }

  private thresholdFor(run: RunState, input: TypingIndicatorInput): number {
    if (input.remoteRunning && !isRunning(input.runState)) return TypingIndicatorState.thinkingStalledAfterMs;
    if (this.activeToolFor(run, input)) return TypingIndicatorState.toolStalledAfterMs;
    if (run.phase === 'streaming' || input.assistantStreaming) return TypingIndicatorState.streamingStalledAfterMs;
    return TypingIndicatorState.thinkingStalledAfterMs;
  }

  private stalledPhaseFor(run: RunState, input: TypingIndicatorInput): TypingIndicatorStalledPhase {
    if (input.remoteRunning && !isRunning(input.runState)) return 'remote';
    if (this.activeToolFor(run, input)) return 'tool';
    if (run.phase === 'streaming' || input.assistantStreaming) return 'streaming';
    return run.phase === 'thinking' ? 'thinking' : null;
  }

  private activeToolFor(run: RunState, input: TypingIndicatorInput): string | null {
    if (!isRunning(run) || run.phase === 'awaiting_approval' || (input.remoteRunning && !isRunning(input.runState))) return null;
    if (run.phase === 'tool') return this.toolName(run.tool);
    return input.activeToolName ? this.toolName(input.activeToolName) : null;
  }

  private toolName(tool: string): string {
    return tool.trim() || 'Tool';
  }

  private apply(kind: TypingIndicatorKind, options: Partial<Pick<TypingIndicatorSnapshot,
    'agents' | 'toolName' | 'retryAvailable' | 'errorMessage' | 'stalledPhase'>> = {}): void {
    const wasStalled = this.mutable.kind === 'stalled';
    const isStalled = kind === 'stalled';
    const shouldRender = kind !== 'hidden' && kind !== 'streaming';
    this.mutable.kind = kind;
    this.mutable.shouldRender = shouldRender;
    this.mutable.waitingFallbackVisible = Boolean(this.input?.waiting && !shouldRender);
    this.mutable.bubbleVisible = kind === 'running' || kind === 'tool' || kind === 'stalled';
    this.mutable.toolName = options.toolName ?? null;
    this.mutable.agents = options.agents ?? [];
    this.mutable.retryAvailable = options.retryAvailable ?? (kind === 'stalled' ? Boolean(this.input?.retryAvailable) : false);
    this.mutable.errorMessage = options.errorMessage ?? null;
    this.mutable.stalledPhase = kind === 'stalled' ? options.stalledPhase ?? null : null;
    this.mutable.lastActivityAt = this.hasKnownActivity ? this.lastActivityAt : 0;
    if (wasStalled !== isStalled) {
      const now = this.clock.now();
      const lastActivityAt = this.lastActivityAt || now;
      const activitySource = this.input?.activitySource ?? 'unknown';
      try {
        this.onStallTransition?.({
          indicator: 'bubble', transition: isStalled ? 'entered' : 'cleared',
          ...(this.input?.clientRunId ? { clientRunId: this.input.clientRunId } : {}),
          activitySource,
          source: isStalled ? 'timer' : activitySource,
          quietMs: Math.max(0, now - lastActivityAt), lastActivityAt, at: now,
        });
      } catch { /* diagnostics must never change indicator behavior */ }
    }
  }
}
