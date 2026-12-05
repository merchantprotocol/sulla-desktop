// SPDX-License-Identifier: GPL-2.0-or-later

import type { ChatStallTraceInput } from '@pkg/agent/services/ChatStallTraceRecorder';

export interface ChatStallTraceIpcEvent {
  sender?: { mainFrame?: unknown } | null;
  senderFrame?: { url?: string } | null;
}

export interface ChatStallTraceConversation {
  id: string;
  type: string;
  channelId: string;
}

export interface ChatStallTraceIpcDependencies {
  localChatChannelId: string;
  isTrustedChatSender(event: ChatStallTraceIpcEvent): boolean;
  resolveConversation(threadId: string): Promise<ChatStallTraceConversation | null>;
  resolveRunId(threadId: string, expectedClientRunId: string): unknown;
  record(input: ChatStallTraceInput, resolvedRunId?: unknown): unknown;
}

/** Validates renderer trace requests and binds them to an existing local chat. */
export class ChatStallTraceIpcService {
  private readonly rendererPhases = new Set(['stall_enter', 'stall_clear', 'stop_snapshot']);
  private readonly indicators = new Set(['bubble', 'glow']);
  private readonly transitions = new Set(['entered', 'cleared']);
  private readonly sources = new Set([
    'timer', 'root_turn', 'chat_activity', 'tool_start', 'tool_result', 'stream',
    'agent_activity', 'user_stop', 'provider_stream', 'cli_output', 'unknown',
  ]);

  constructor(private readonly dependencies: ChatStallTraceIpcDependencies) {}

  async record(event: ChatStallTraceIpcEvent, raw: unknown): Promise<void> {
    try {
      if (!this.dependencies.isTrustedChatSender(event)) return;
      const projected = this.project(raw);
      if (!projected) return;

      // Capture the canonical run synchronously against the renderer's opaque
      // transition identity. The conversation lookup below is asynchronous and
      // a newer run may replace graph metadata while it is pending.
      const clientRunId = typeof projected.clientRunId === 'string' ? projected.clientRunId : undefined;
      const runId = clientRunId
        ? this.dependencies.resolveRunId(projected.threadId as string, clientRunId)
        : undefined;

      const conversation = await this.dependencies.resolveConversation(projected.threadId as string);
      if (!conversation || conversation.type !== 'graph' || conversation.channelId !== this.dependencies.localChatChannelId || conversation.id !== projected.threadId) return;

      // The renderer's run id is never accepted. Only the pre-lookup snapshot
      // can establish canonical backend correlation; mismatch stays unknown.
      this.dependencies.record({ ...projected, threadId: conversation.id, ...(runId ? { runId } : {}) }, runId);
    } catch {
      // Diagnostics must never delay, throw into, or interrupt a Stop action.
    }
  }

  private project(raw: unknown): ChatStallTraceInput | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    if (typeof value.threadId !== 'string' || value.threadId.length > 100) return undefined;
    if (typeof value.phase !== 'string' || !this.rendererPhases.has(value.phase)) return undefined;

    const phase = value.phase as 'stall_enter' | 'stall_clear' | 'stop_snapshot';
    const input: ChatStallTraceInput = { threadId: value.threadId, phase };
    if (typeof value.clientRunId === 'string' && value.clientRunId.length > 0 && value.clientRunId.length <= 512) {
      input.clientRunId = value.clientRunId;
    }
    if (phase === 'stop_snapshot') {
      input.source = 'user_stop';
    } else {
      if (typeof value.indicator !== 'string' || !this.indicators.has(value.indicator)) return undefined;
      if (typeof value.transition !== 'string' || !this.transitions.has(value.transition)) return undefined;
      if ((phase === 'stall_enter' && value.transition !== 'entered') || (phase === 'stall_clear' && value.transition !== 'cleared')) return undefined;
      input.indicator = value.indicator;
      input.transition = value.transition;
      if (typeof value.source === 'string' && this.sources.has(value.source)) input.source = value.source;
    }
    if (typeof value.activitySource === 'string' && this.sources.has(value.activitySource)) input.activitySource = value.activitySource;
    if (typeof value.quietMs === 'number' && Number.isFinite(value.quietMs)) input.quietMs = value.quietMs;
    if (typeof value.lastActivityAt === 'number' && Number.isFinite(value.lastActivityAt)) input.lastActivityAt = value.lastActivityAt;
    if (typeof value.at === 'number' && Number.isFinite(value.at)) input.at = value.at;
    return input;
  }
}
