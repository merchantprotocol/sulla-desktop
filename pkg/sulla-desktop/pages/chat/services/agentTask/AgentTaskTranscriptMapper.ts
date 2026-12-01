// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message, NoticeMessage, SullaMessage, ThinkingMessage, ToolMessage, UserMessage } from '../../models/Message';
import { asMessageId } from '../../types/chat';

import type { AgentTaskIdentity, AgentTaskTranscriptEntry, AgentTaskTranscriptNotice } from './AgentTaskTranscriptTypes';

/**
 * Maps a sub-agent's logged transcript entries onto the same typed messages a chat the
 * human started holds, so Brief / Standard / Detailed project them unchanged:
 *   brief, user, steer → UserMessage (what the agent was told)
 *   assistant          → SullaMessage (interim; the newest one is final when no result exists)
 *   checkin            → SullaMessage, interim (Standard and Detailed; Brief shows the outcome)
 *   result             → SullaMessage, final
 *   thinking           → ThinkingMessage, settled
 *   tool               → ToolMessage with name, status, duration, previews and a lazy full-payload ref
 * Text is used verbatim: the main process already redacted it.
 */
export class AgentTaskTranscriptMapper {
  static readonly idPrefix = 'agent-task:';
  static readonly noticeId = 'agent-task-notice';

  constructor(private readonly identity: AgentTaskIdentity) {}

  static messageIdFor(entryId: string): string { return `${ AgentTaskTranscriptMapper.idPrefix }${ entryId }` }

  /** Entry id behind a hydrated message id, or undefined for any other message. */
  static entryIdOf(messageId: string): string | undefined {
    return messageId.startsWith(AgentTaskTranscriptMapper.idPrefix) ? messageId.slice(AgentTaskTranscriptMapper.idPrefix.length) : undefined;
  }

  /**
   * @param finalAssistantEntryId the assistant entry treated as the turn-ending reply when
   * the task has no result entry yet (Brief must still show the latest outcome).
   */
  map(entries: readonly AgentTaskTranscriptEntry[], finalAssistantEntryId?: string): Message[] {
    return entries.flatMap(entry => {
      const message = this.mapEntry(entry, entry.id === finalAssistantEntryId);
      return message ? [message] : [];
    });
  }

  mapEntry(entry: AgentTaskTranscriptEntry, finalAssistant = false): Message | null {
    if (!entry?.id) return null;
    const id = asMessageId(AgentTaskTranscriptMapper.messageIdFor(entry.id));
    const createdAt = this.time(entry.ts);
    const text = typeof entry.text === 'string' ? entry.text : '';
    switch (entry.kind) {
      case 'brief':
      case 'user':
      case 'steer':
        return text.trim() ? { id, kind: 'user', text, createdAt } satisfies UserMessage : null;
      case 'assistant':
        return text.trim() ? { id, kind: 'sulla', text, createdAt, replyDisposition: finalAssistant ? 'final' : 'interim' } satisfies SullaMessage : null;
      case 'checkin':
        return text.trim() ? { id, kind: 'sulla', text, createdAt, replyDisposition: 'interim' } satisfies SullaMessage : null;
      case 'result':
        return text.trim() ? { id, kind: 'sulla', text, createdAt, replyDisposition: 'final' } satisfies SullaMessage : null;
      case 'thinking':
        return text.trim()
          ? { id, kind: 'thinking', thoughts: [text], startedAt: createdAt, completed: true, completedAt: createdAt, createdAt } satisfies ThinkingMessage
          : null;
      case 'tool':
        return entry.tool ? this.tool(entry, id, createdAt) : null;
      default:
        return null;
    }
  }

  /** All notices as one neutral line at the top of the conversation. */
  notice(notices: readonly AgentTaskTranscriptNotice[], createdAt: number): NoticeMessage | null {
    const texts = [...new Set(notices.map(notice => notice?.text?.trim()).filter((text): text is string => !!text))];
    if (!texts.length) return null;
    return { id: asMessageId(AgentTaskTranscriptMapper.noticeId), kind: 'notice', text: texts.join(' · '), createdAt };
  }

  private tool(entry: AgentTaskTranscriptEntry, id: ToolMessage['id'], createdAt: number): ToolMessage {
    const tool = entry.tool!;
    const name = tool.name || 'Tool';
    const failed = tool.status === 'error';
    const duration = this.durationLabel(tool.durationMs);
    const threadId = this.identity.threadId ?? '';
    return {
      id,
      kind:             'tool',
      // The log records when the result landed; the step started its duration earlier.
      createdAt:        tool.durationMs !== null && tool.durationMs >= 0 ? createdAt - tool.durationMs : createdAt,
      tool:             name,
      recordedToolName: name,
      desc:             '',
      status:           tool.status,
      input:            tool.argsPreview,
      ...(failed ? { error: tool.resultPreview } : { output: tool.resultPreview }),
      ...(duration ? { meta: duration } : {}),
      // Every hydrated tool keeps its call id so live events for the same call are recognised;
      // the entry id fetches the full (still redacted) input and output on demand.
      toolPayloadRef:   {
        threadId,
        toolRunId: tool.callId || entry.id,
        agentTask: { ...this.taskFields(), entryId: entry.id, hasMore: tool.hasMore },
      },
    };
  }

  private taskFields(): AgentTaskIdentity {
    const { jobId, taskIndex, threadId } = this.identity;
    return { ...(jobId ? { jobId } : {}), ...(Number.isInteger(taskIndex) ? { taskIndex } : {}), ...(threadId ? { threadId } : {}) };
  }

  /** Same form DetailedTraceProjection already reads from legacy string meta ("850ms", "2.4s"). */
  private durationLabel(durationMs: number | null): string | undefined {
    if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
    return durationMs < 1_000 ? `${ Math.round(durationMs) }ms` : `${ (durationMs / 1_000).toFixed(1) }s`;
  }

  private time(ts: string): number {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : 0;
  }
}
