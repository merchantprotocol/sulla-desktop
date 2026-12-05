// SPDX-License-Identifier: GPL-2.0-or-later

import type { ChatStallTraceSource } from '@pkg/agent/services/ChatStallTraceRecorder';

export interface RendererChatStallTraceInput {
  threadId: string;
  clientRunId?: string;
  phase: 'stall_enter' | 'stall_clear' | 'stop_snapshot';
  indicator?: 'bubble' | 'glow';
  transition?: 'entered' | 'cleared';
  source?: ChatStallTraceSource;
  activitySource?: ChatStallTraceSource;
  quietMs?: number;
  lastActivityAt?: number;
  at?: number;
}

export interface ChatStallTraceSender {
  send(channel: 'chat-stall-trace:record', payload: unknown): void;
}

/** Renderer-to-main fire-and-forget bridge for content-free chat diagnostics. */
export class ChatStallTraceClient {
  constructor(private readonly sender: ChatStallTraceSender) {}

  record(input: RendererChatStallTraceInput): void {
    try {
      // Copy only the bounded diagnostic vocabulary. Accidental prompt/result fields
      // on a caller object never cross IPC, and this path never waits on the writer.
      const payload = {
        threadId: input.threadId,
        ...(input.clientRunId !== undefined ? { clientRunId: input.clientRunId } : {}),
        phase: input.phase,
        ...(input.indicator !== undefined ? { indicator: input.indicator } : {}),
        ...(input.transition !== undefined ? { transition: input.transition } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
        ...(input.activitySource !== undefined ? { activitySource: input.activitySource } : {}),
        ...(input.quietMs !== undefined ? { quietMs: input.quietMs } : {}),
        ...(input.lastActivityAt !== undefined ? { lastActivityAt: input.lastActivityAt } : {}),
        ...(input.at !== undefined ? { at: input.at } : {}),
      };
      this.sender.send('chat-stall-trace:record', payload);
    } catch { /* tracing cannot delay or break chat */ }
  }
}
