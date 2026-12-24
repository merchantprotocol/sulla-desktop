// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentRowState } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { Message, StreamingMessage, ToolMessage } from '../../models/Message';
import type { ReportingLevel } from '../../models/ReportingLevel';
import type { RunState } from '../../models/RunState';
import { isRunning } from '../../models/RunState';
import { TranscriptReporting } from './toolGroups';
import { TypingIndicatorState, type TypingIndicatorAgent, type TypingIndicatorInput } from './TypingIndicatorState';
import type { ChatStallTraceSource } from '@pkg/agent/services/ChatStallTraceRecorder';

/** The scoped sub-agent fields the typing bubble reads (a PresentedThreadAgent satisfies it). */
export interface TypingIndicatorAgentSource {
  readonly state: AgentRowState;
  readonly initials: string;
  readonly agentId: string | null;
  readonly lane: string;
  readonly row: {
    readonly key: string;
    readonly lastActivityAt?: string | null;
    readonly lastCheckinAt?: string | null;
    readonly toolInFlight?: { readonly name: string; readonly since: string } | null;
  };
}

/** Everything live the transcript knows about the current turn. */
export interface TypingIndicatorSource {
  readonly threadId: string;
  readonly threadUpdatedAt: number;
  /** The transcript's reporting level; Brief hides live streaming text. */
  readonly reportingLevel: ReportingLevel;
  readonly runState: RunState;
  /** A remote/mobile-driven run is live; the local runState stays idle. */
  readonly remoteRunning: boolean;
  readonly messages: readonly Message[];
  readonly agents: readonly TypingIndicatorAgentSource[];
  readonly waiting: boolean;
  readonly retryAvailable: boolean;
}

/**
 * Turns transcript, run and sub-agent state into the typing bubble's input.
 * The activity key changes only when a real run, token or agent event arrives,
 * which is what resets the bubble's 60-second stall timer.
 */
export class TypingIndicatorInputBuilder {
  constructor(private readonly reporting: TranscriptReporting = new TranscriptReporting()) {}

  build(source: TypingIndicatorSource): TypingIndicatorInput {
    const { runState, remoteRunning } = source;
    const currentTurn = this.currentTurn(source.messages);
    const streaming = currentTurn.filter((message): message is StreamingMessage => message.kind === 'streaming');
    const runningTool = [...currentTurn].reverse().find((message): message is ToolMessage => message.kind === 'tool' && message.status === 'running');
    const activeToolName = runState.phase === 'tool'
      ? runState.tool
      : runningTool ? (runningTool.recordedToolName || runningTool.tool) : null;
    const agents = source.agents.map(agent => this.agent(agent));
    const runAt = 'startedAt' in runState ? runState.startedAt : 'at' in runState ? runState.at : 0;
    const activityCandidates: Array<{ at: number; source: ChatStallTraceSource }> = [
      { at: runAt, source: 'root_turn' },
      { at: source.threadUpdatedAt, source: 'chat_activity' },
      ...(runningTool ? [{ at: runningTool.createdAt, source: 'tool_start' as const }] : []),
      ...source.agents.flatMap(agent => [
        TypingIndicatorState.timestamp(agent.row.lastActivityAt),
        TypingIndicatorState.timestamp(agent.row.lastCheckinAt),
        TypingIndicatorState.timestamp(agent.row.toolInFlight?.since),
      ].map(at => ({ at, source: 'agent_activity' as const }))),
    ];
    const lastActivity = activityCandidates.reduce((latest, candidate) => candidate.at > latest.at ? candidate : latest,
      { at: 0, source: 'unknown' as const });
    const activityAt = lastActivity.at;
    const needsRunStateVerification = !remoteRunning && isRunning(runState)
      && this.finalReplyAwaitingIdle(currentTurn, source, runAt);
    const currentUserMessage = [...source.messages].reverse().find(message => message.kind === 'user');
    const clientRunId = runState.phase === 'thinking' || runState.phase === 'tool' || runState.phase === 'streaming' || runState.phase === 'awaiting_approval'
      ? String(runState.messageId)
      : currentUserMessage ? String(currentUserMessage.id) : undefined;
    const activityKey = JSON.stringify([
      source.threadId, runState.phase, runAt, remoteRunning,
      runState.phase === 'tool' ? runState.tool : '',
      runningTool?.id ?? '', activeToolName ?? '',
      source.threadUpdatedAt,
      agents.map(agent => [agent.key, agent.activityKey]),
      streaming.map(message => [message.id, message.text.length]),
    ]);
    return {
      runState,
      activeToolName,
      remoteRunning,
      agents,
      waiting: source.waiting,
      assistantStreaming: streaming.length > 0,
      streamingTextVisible: this.reporting.showsStreamingText(source.reportingLevel),
      finalReply: !remoteRunning && (TypingIndicatorState.hasTerminalReply(currentTurn, runState) ||
        this.hasVisibleFinalReply(currentTurn, source.reportingLevel)),
      needsRunStateVerification,
      retryAvailable: source.retryAvailable,
      activityAt,
      ...(clientRunId ? { clientRunId } : {}),
      activitySource: lastActivity.source,
      activityKey,
    };
  }

  /**
   * Brief keeps the bubble through streaming, so the turn-ending reply itself
   * closes it; the root run can still read 'streaming' for a moment after the
   * final segment lands, and the bubble must never sit beside that reply.
   */
  private hasVisibleFinalReply(currentTurn: readonly Message[], level: ReportingLevel): boolean {
    if (this.reporting.showsStreamingText(level)) return false;
    const last = currentTurn[currentTurn.length - 1];
    return last?.kind === 'sulla' && last.replyDisposition === 'final';
  }

  private finalReplyAwaitingIdle(currentTurn: readonly Message[], source: TypingIndicatorSource, runAt: number): boolean {
    const last = currentTurn[currentTurn.length - 1];
    if (last?.kind !== 'sulla' || last.replyDisposition !== 'final') return false;
    const sameStreamMessage = source.runState.phase === 'streaming' && source.runState.messageId === last.id;
    if (runAt > last.createdAt && runAt > 0 && !sameStreamMessage) return false;
    return !source.agents.some(agent => agent.state === 'working' && [
      TypingIndicatorState.timestamp(agent.row.lastActivityAt),
      TypingIndicatorState.timestamp(agent.row.lastCheckinAt),
      TypingIndicatorState.timestamp(agent.row.toolInFlight?.since),
    ].some(at => at > last.createdAt));
  }

  /** Messages after the latest user message. */
  private currentTurn(messages: readonly Message[]): readonly Message[] {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]!.kind === 'user') return messages.slice(index + 1);
    }
    return [];
  }

  private agent(agent: TypingIndicatorAgentSource): TypingIndicatorAgent {
    const { row } = agent;
    return {
      key: row.key,
      initials: agent.initials,
      name: agent.agentId ?? agent.lane,
      state: agent.state,
      activityKey: [agent.state, row.lastActivityAt ?? '', row.lastCheckinAt ?? '',
        row.toolInFlight?.since ?? '', row.toolInFlight?.name ?? ''].join(':'),
    };
  }
}
