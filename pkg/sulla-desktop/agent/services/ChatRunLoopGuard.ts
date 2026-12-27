// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import { SilentTurnLedger, type SilentTurnDispositionRecord, type TurnInputIdentity } from './SilentTurnLedger';

export interface ChatRunLoopGuardMetadata {
  consecutiveEmptyRuns: number;
  emptyRunMessageCount?: number;
  emptyRunInputKey?: string;
  lastEmptyRunAtMs?: number;
  emptyRunBackoffDispatches?: number;
  consecutiveAgentRounds: number;
  stopped: boolean;
  stopReason?: string;
  stopRuns?: number;
  stoppedAtMessageCount?: number;
  stoppedAtInputKey?: string;
  stopNoticePosted: boolean;
  stopGeneration: number;
  activeRunId?: string;
}

export interface ChatRunLoopTicket {
  runId: string;
  input: TurnInputIdentity;
  startMessageCount: number;
  outputCountBefore: number;
  agentOriginated: boolean;
}

export interface ChatRunStartDecision {
  shouldStart: boolean;
  reason?: 'unchanged-input' | 'already-delivered' | 'task-returned' | 'retry-backoff' | 'guard-stopped';
  alreadyAnswered?: boolean;
  stopNoticeRequired?: boolean;
  stopReason?: string;
  stopRuns?: number;
  stoppedAtMessageCount?: number;
  stopGeneration?: number;
  repeatedSteerMessageIds?: string[];
  ticket?: ChatRunLoopTicket;
}

export interface ChatRunCompletionDecision {
  stoppedNow: boolean;
  stopNoticeRequired: boolean;
  stopReason?: string;
  stopRuns?: number;
  stoppedAtMessageCount?: number;
  stopGeneration?: number;
}

/** Per-thread dispatch backstop. Durable counters live in thread metadata. */
export class ChatRunLoopGuard {
  static readonly METADATA_KEY = 'chatRunLoopGuard';
  static readonly RETRY_BACKOFF_MS = 30_000;
  static readonly MAX_EMPTY_RETRIES = 2;
  static readonly MAX_EMPTY_BACKOFF_DISPATCHES = ChatRunLoopGuard.MAX_EMPTY_RETRIES;
  static readonly MAX_EMPTY_RUNS = ChatRunLoopGuard.MAX_EMPTY_RETRIES + 1;
  static readonly AGENT_ROUND_CAP = 20;
  static readonly MAX_CACHED_THREADS = 512;
  static readonly NOTICE_SOURCE = 'chat_run_loop_guard';

  private readonly stateByThreadId = new Map<string, ChatRunLoopGuardMetadata>();

  constructor(
    private readonly dispositionLedger = new SilentTurnLedger(),
    private readonly now: () => number = () => Date.now(),
    private readonly log: (line: string) => void = line => console.log(line),
  ) {}

  beginRun(input: {
    threadId: string;
    metadata: Record<string, any>;
    messages: readonly ChatMessage[];
    runId: string;
    humanInput: boolean;
    agentOriginated: boolean;
    outputCount: number;
    terminalTask?: { jobId: string; taskIndex: number };
  }): ChatRunStartDecision {
    const state = this.stateFor(input.threadId, input.metadata);
    const messageCount = input.messages.length;
    const latestInput = this.dispositionLedger.captureInput(input.messages);
    const pendingSteerInputs = input.messages.flatMap((message, index) =>
      index !== latestInput.messageIndex && message.metadata?.steerPending === true
        ? [this.dispositionLedger.captureInput([message], index)]
        : []);
    const turnInput = this.dispositionLedger.combineInputs(latestInput, pendingSteerInputs);
    const inputKey = this.dispositionLedger.identityKey(turnInput);
    const repeatedSteerMessageIds = input.messages.flatMap(message => {
      if (message.metadata?.steerPending !== true || typeof message.id !== 'string') return [];
      const steerInput = this.dispositionLedger.captureInput([message]);
      return this.dispositionLedger.alreadyDelivered(input.metadata, steerInput) ? [message.id] : [];
    });

    if (input.humanInput) {
      this.resetForHumanInput(state, input.metadata);
    }

    if (!input.humanInput && input.terminalTask) {
      this.log(`[ChatRunLoopGuard] skip chat=${ input.threadId } reason=task-returned job=${ input.terminalTask.jobId } task=${ input.terminalTask.taskIndex }`);
      this.persist(input.threadId, input.metadata, state);
      return { shouldStart: false, reason: 'task-returned', alreadyAnswered: true, repeatedSteerMessageIds };
    }

    if (state.stopped) {
      const pendingSteerHasNewStableId = pendingSteerInputs.some(steerInput =>
        steerInput.stableInputIds.length > 0 && !this.dispositionLedger.alreadyDelivered(input.metadata, steerInput));
      const pendingSteerHasNewAnonymousMessage = pendingSteerInputs.some(steerInput =>
        steerInput.stableInputIds.length === 0
        && steerInput.source !== 'agent_heartbeat'
        && state.stoppedAtMessageCount !== undefined
        && steerInput.messageIndex >= state.stoppedAtMessageCount);
      const hasNewAppendedInput = this.hasNewAppendedInput(
        input.messages,
        input.metadata,
        state.stoppedAtMessageCount,
      );
      const heartbeatWithoutStableId = latestInput.source === 'agent_heartbeat' && !latestInput.stableInputIds.length;
      const repeatedStableInput = latestInput.stableInputIds.length > 0
        && this.dispositionLedger.alreadyDelivered(input.metadata, latestInput);
      const unchangedAnonymousInput = !latestInput.stableInputIds.length
        && state.stoppedAtMessageCount === messageCount
        && (!state.stoppedAtInputKey || state.stoppedAtInputKey === inputKey);
      if (input.agentOriginated || (!pendingSteerHasNewStableId && !pendingSteerHasNewAnonymousMessage && !hasNewAppendedInput
          && (heartbeatWithoutStableId || repeatedStableInput || unchangedAnonymousInput))) {
        this.persist(input.threadId, input.metadata, state);
        return {
          shouldStart: false,
          reason: 'guard-stopped',
          alreadyAnswered: true,
          repeatedSteerMessageIds,
          stopNoticeRequired: !state.stopNoticePosted,
          stopReason: state.stopReason,
          stopRuns: state.stopRuns,
          stoppedAtMessageCount: state.stoppedAtMessageCount,
          stopGeneration: state.stopGeneration,
        };
      }

      // A stopped chat cannot be resumed by another autonomous peer exchange.
      // Human input already cleared the stop above; other genuinely new inputs
      // may start a fresh run.
      state.stopped = false;
      delete state.stopReason;
      delete state.stopRuns;
      delete state.stoppedAtMessageCount;
      delete state.stoppedAtInputKey;
      state.stopNoticePosted = false;
    }

    // Old metadata only remembered message count, which can collapse distinct
    // peer inputs that happen to share a transcript length. Drop that legacy
    // count-based backoff state on its first read after this upgrade.
    if (turnInput.source === 'agent_heartbeat' || (state.consecutiveEmptyRuns > 0
        && (state.emptyRunInputKey !== inputKey || state.emptyRunMessageCount !== messageCount))) {
      state.consecutiveEmptyRuns = 0;
      delete state.emptyRunMessageCount;
      delete state.emptyRunInputKey;
      delete state.lastEmptyRunAtMs;
      delete state.emptyRunBackoffDispatches;
    }

    const retryingSameEmptyInput = state.consecutiveEmptyRuns > 0
      && state.emptyRunInputKey === inputKey
      && state.emptyRunMessageCount === messageCount;
    if (!input.humanInput && retryingSameEmptyInput) {
      // Keep the same-input suppression sticky after repeated backoff polls;
      // otherwise the original completion timestamp expires and every replay starts.
      if ((state.emptyRunBackoffDispatches ?? 0) >= ChatRunLoopGuard.MAX_EMPTY_BACKOFF_DISPATCHES) {
        this.log(`[ChatRunLoopGuard] skip chat=${ input.threadId } reason=unchanged-input messages=${ messageCount }`);
        this.persist(input.threadId, input.metadata, state);
        return { shouldStart: false, reason: 'unchanged-input', alreadyAnswered: true };
      }

      const elapsed = this.now() - (state.lastEmptyRunAtMs ?? 0);
      if (elapsed < ChatRunLoopGuard.RETRY_BACKOFF_MS) {
        this.log(`[ChatRunLoopGuard] skip chat=${ input.threadId } reason=retry-backoff messages=${ messageCount }`);
        state.emptyRunBackoffDispatches = (state.emptyRunBackoffDispatches ?? 0) + 1;
        this.dispositionLedger.record(input.metadata, turnInput, messageCount, false, this.now());
        this.persist(input.threadId, input.metadata, state);
        return { shouldStart: false, reason: 'retry-backoff', alreadyAnswered: true };
      }
    }

    if (!input.humanInput && !retryingSameEmptyInput
        && this.dispositionLedger.alreadyAnswered(input.metadata, turnInput, messageCount)) {
      if (turnInput.stableInputIds.length) {
        this.log(`[ChatRunLoopGuard] skip chat=${ input.threadId } reason=already-delivered input=${ turnInput.stableInputIds[0] }`);
      } else {
        this.log(`[ChatRunLoopGuard] skip chat=${ input.threadId } reason=unchanged-input messages=${ messageCount }`);
      }
      this.persist(input.threadId, input.metadata, state);
      return {
        shouldStart: false,
        reason: turnInput.stableInputIds.length ? 'already-delivered' : 'unchanged-input',
        alreadyAnswered: true,
        repeatedSteerMessageIds,
      };
    }

    if (!input.agentOriginated) state.consecutiveAgentRounds = 0;
    if (retryingSameEmptyInput) state.emptyRunBackoffDispatches = 0;
    state.activeRunId = input.runId;
    this.persist(input.threadId, input.metadata, state);
    return {
      shouldStart: true,
      ticket: {
        runId: input.runId,
        input: turnInput,
        startMessageCount: messageCount,
        outputCountBefore: input.outputCount,
        agentOriginated: input.agentOriginated && !input.humanInput,
      },
    };
  }

  completeRun(input: {
    threadId: string;
    metadata: Record<string, any>;
    messages: readonly ChatMessage[];
    ticket: ChatRunLoopTicket;
    outputCount: number;
    turnDone: boolean;
    /** The run's only output was a "[SILENT]" reply (no tool call): not usable output. */
    silentOnly?: boolean;
  }): ChatRunCompletionDecision {
    const state = this.stateFor(input.threadId, input.metadata);
    if (state.activeRunId !== input.ticket.runId) {
      return { stoppedNow: false, stopNoticeRequired: false };
    }
    delete state.activeRunId;

    const messageCount = input.messages.length;
    const usableOutput = input.outputCount > input.ticket.outputCountBefore && input.silentOnly !== true;
    if (input.turnDone) {
      this.dispositionLedger.record(input.metadata, input.ticket.input, messageCount, usableOutput, this.now());
      const latestInput = this.dispositionLedger.captureInput(input.messages);
      const sameInputMessage = this.dispositionLedger.identityKey(latestInput)
        === this.dispositionLedger.identityKey(input.ticket.input);
      if (!usableOutput && input.ticket.input.source !== 'agent_heartbeat'
          // A silent reply appends its own assistant message; the input is still unchanged.
          && sameInputMessage && (input.silentOnly === true || messageCount === input.ticket.startMessageCount)) {
        const inputKey = this.dispositionLedger.identityKey(input.ticket.input);
        if (state.emptyRunInputKey === inputKey) state.consecutiveEmptyRuns++;
        else state.consecutiveEmptyRuns = 1;
        state.emptyRunMessageCount = messageCount;
        state.emptyRunInputKey = inputKey;
        state.lastEmptyRunAtMs = this.now();
        state.emptyRunBackoffDispatches = 0;
      } else {
        state.consecutiveEmptyRuns = 0;
        delete state.emptyRunMessageCount;
        delete state.emptyRunInputKey;
        delete state.lastEmptyRunAtMs;
        delete state.emptyRunBackoffDispatches;
      }

      // agentOriginated is set only for actual peer inbox/A2A exchanges. A
      // non-empty reply can still perpetuate an autonomous peer loop, so those
      // rounds consume the same capped budget as silent peer turns.
      if (input.ticket.agentOriginated) state.consecutiveAgentRounds++;
      else state.consecutiveAgentRounds = 0;
    }

    if (input.turnDone && input.ticket.agentOriginated
        && state.consecutiveAgentRounds >= ChatRunLoopGuard.AGENT_ROUND_CAP) {
      return this.stop(input.threadId, input.metadata, state, 'agent-round-cap', state.consecutiveAgentRounds,
        this.dispositionLedger.identityKey(input.ticket.input), messageCount);
    }
    if (state.consecutiveEmptyRuns >= ChatRunLoopGuard.MAX_EMPTY_RUNS) {
      return this.stop(input.threadId, input.metadata, state, 'repeated-empty-runs', state.consecutiveEmptyRuns,
        this.dispositionLedger.identityKey(input.ticket.input), messageCount);
    }

    this.persist(input.threadId, input.metadata, state);
    return { stoppedNow: false, stopNoticeRequired: false };
  }

  markStopNoticePosted(threadId: string, metadata: Record<string, any>, messageCount?: number): void {
    const state = this.stateFor(threadId, metadata);
    state.stopNoticePosted = true;
    if (Number.isSafeInteger(messageCount) && messageCount! >= 0) {
      state.stoppedAtMessageCount = messageCount;
      const disposition = metadata[SilentTurnLedger.METADATA_KEY] as SilentTurnDispositionRecord | undefined;
      if (disposition) disposition.messageCount = messageCount!;
    }
    this.persist(threadId, metadata, state);
  }

  private resetForHumanInput(state: ChatRunLoopGuardMetadata, metadata: Record<string, any>): void {
    state.consecutiveEmptyRuns = 0;
    delete state.emptyRunMessageCount;
    delete state.emptyRunInputKey;
    delete state.lastEmptyRunAtMs;
    delete state.emptyRunBackoffDispatches;
    state.consecutiveAgentRounds = 0;
    state.stopped = false;
    delete state.stopReason;
    delete state.stopRuns;
    delete state.stoppedAtMessageCount;
    delete state.stoppedAtInputKey;
    state.stopNoticePosted = false;
    delete state.activeRunId;
    this.dispositionLedger.clear(metadata);
  }

  private hasNewAppendedInput(
    messages: readonly ChatMessage[],
    metadata: Record<string, any>,
    stoppedAtMessageCount: number | undefined,
  ): boolean {
    if (!Number.isSafeInteger(stoppedAtMessageCount)) return false;
    for (let index = stoppedAtMessageCount!; index < messages.length; index++) {
      const message = messages[index];
      if (message.role !== 'user' && message.role !== 'system') continue;
      const appendedInput = this.dispositionLedger.captureInput([message], index);
      if (appendedInput.stableInputIds.length > 0) {
        if (!this.dispositionLedger.alreadyDelivered(metadata, appendedInput)) return true;
        continue;
      }
      if (appendedInput.source !== 'agent_heartbeat') return true;
    }
    return false;
  }

  private stop(
    threadId: string,
    metadata: Record<string, any>,
    state: ChatRunLoopGuardMetadata,
    reason: string,
    runs: number,
    inputKey: string,
    messageCount: number,
  ): ChatRunStartDecision & ChatRunCompletionDecision {
    if (!state.stopped) {
      state.stopped = true;
      state.stopReason = reason;
      state.stopRuns = runs;
      state.stoppedAtMessageCount = messageCount;
      state.stoppedAtInputKey = inputKey;
      state.stopNoticePosted = false;
      state.stopGeneration = Number.isSafeInteger(state.stopGeneration) && state.stopGeneration >= 0
        ? state.stopGeneration + 1
        : 1;
      this.log(`[ChatRunLoopGuard] stopped chat=${ threadId } reason=${ reason } runs=${ runs } messages=${ messageCount }`);
    }
    this.persist(threadId, metadata, state);
    return {
      shouldStart: false,
      stoppedNow: true,
      reason: 'guard-stopped',
      stopNoticeRequired: !state.stopNoticePosted,
      stopReason: state.stopReason,
      stopRuns: state.stopRuns,
      stoppedAtMessageCount: state.stoppedAtMessageCount,
      stopGeneration: state.stopGeneration,
    };
  }

  private stateFor(threadId: string, metadata: Record<string, any>): ChatRunLoopGuardMetadata {
    const current = this.stateByThreadId.get(threadId);
    const persisted = metadata[ChatRunLoopGuard.METADATA_KEY] as Partial<ChatRunLoopGuardMetadata> | undefined;
    if (current && persisted === current) return current;

    const state: ChatRunLoopGuardMetadata = {
      consecutiveEmptyRuns: 0,
      consecutiveAgentRounds: 0,
      stopped: false,
      stopNoticePosted: false,
      stopGeneration: 0,
      ...persisted,
    };
    this.stateByThreadId.set(threadId, state);
    metadata[ChatRunLoopGuard.METADATA_KEY] = state;
    return state;
  }

  private persist(threadId: string, metadata: Record<string, any>, state: ChatRunLoopGuardMetadata): void {
    this.stateByThreadId.delete(threadId);
    this.stateByThreadId.set(threadId, state);
    metadata[ChatRunLoopGuard.METADATA_KEY] = state;
    if (this.stateByThreadId.size > ChatRunLoopGuard.MAX_CACHED_THREADS) {
      const oldestThreadId = this.stateByThreadId.keys().next().value as string | undefined;
      if (oldestThreadId) this.stateByThreadId.delete(oldestThreadId);
    }
  }
}
