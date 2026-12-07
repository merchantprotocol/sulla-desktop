// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * MessageDispatcher — handler registry for WebSocket message types.
 *
 * Replaces the monolithic switch statement in AgentPersonaService.handleWebSocketMessage()
 * with a type → handler map. Each handler is a standalone function that receives a
 * DispatchContext for accessing shared state (messages, refs, helpers).
 *
 * To add a new message type:
 *   1. Write a handler function: (ctx, agentId, threadId, msg) => void
 *   2. Register it: dispatcher.register('my_type', myHandler)
 *
 * Handler functions are testable in isolation — they only depend on DispatchContext,
 * not on the full AgentPersonaService.
 */

import type { WebSocketMessage } from '@pkg/agent/services/WebSocketClientService';
import { formatToolCard, formatToolResult, TOOL_PAYLOAD_POINTER_THRESHOLD } from '@pkg/agent/tools/toolCardFormatters';
import { ToolResultCardProjector } from './ToolResultCardProjector';
import { dispatchLogger as console } from '@pkg/agent/utils/agentLogger';
import { stripProtocolTagsForUi, stripProtocolTagsStreaming } from '@pkg/agent/utils/stripProtocolTags';
import { isTerminalRunError } from '@pkg/agent/workflow/agentNodeError';
import { AgentReadinessStatus } from '@pkg/shared/agentReadinessStatus';
import { readAgentResultCard } from '@pkg/shared/agentResults/AgentResultCard';
import type { A2aInboundEnvelope, RemoteA2aStopMetadata } from '@pkg/shared/conversationServerA2a';

import type { ChatMessage, AgentPersonaRegistry, RemoteA2aMessageMetadata } from '../registry/AgentPersonaRegistry';
import type { Ref } from 'vue';

const MAX_THINKING_CHARS = 10_000;
const RECENT_CHAT_EVENT_LIMIT = 4_096;

function uniqueMessageId(ctx: DispatchContext, baseId: string): string {
  let id = baseId;
  for (let n = 1; ctx.messages.some(message => message.id === id); n++) id = `${ baseId }_${ n }`;
  return id;
}

/** All views derive the same persisted row key from the producer's event envelope. */
function chatEventMessageId(ctx: DispatchContext, agentId: string, threadId: string, msg: WebSocketMessage, kind = msg.type): string {
  if (!msg.id) return uniqueMessageId(ctx, `${ Date.now() }_ws_${ kind }`);
  return `ws_${ kind }_${ encodeURIComponent(JSON.stringify([agentId, threadId, msg.id])) }`;
}

function appendThinkingMessage(
  ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage, content: string, reportingActivity?: 'status' | 'tool',
): void {
  const last = ctx.messages[ctx.messages.length - 1] as (ChatMessage & { _completed?: boolean }) | undefined;
  const sourceId = msg.id ? chatEventMessageId(ctx, agentId, msgThreadId, msg) : undefined;
  // Only adjacent events in the same open segment may share a source
  // record. Otherwise a later status can jump ahead of a decision or evidence.
  if (!reportingActivity && !last?.reportingActivity && !last?.chatToolActivity && last?.kind === 'thinking' && last.role === 'assistant' && last.channelId === agentId
    && last.threadId === msgThreadId && !last._completed) {
    const combined = `${ last.content }\n\n${ content }`;
    if (combined.length <= MAX_THINKING_CHARS) {
      ctx.messages[ctx.messages.length - 1] = {
        ...last,
        content: combined,
        ...(sourceId ? { thinkingEventIds: [...last.thinkingEventIds ?? [], sourceId] } : {}),
      };
      return;
    }
    // The cap bounds each accumulated bubble, not the history: seal it and
    // start another so long native thoughts are never tail-truncated.
    last._completed = true;
  }

  const id = chatEventMessageId(ctx, agentId, msgThreadId, msg, 'thinking');
  ctx.messages.push({
    id, channelId: agentId, threadId: msgThreadId, role: 'assistant', kind: 'thinking', content, reportingActivity,
    ...(sourceId ? { thinkingEventIds: [sourceId] } : {}),
    ...(Number.isFinite(msg.timestamp) ? { createdAt: msg.timestamp } : {}),
  });
}

function contentToString(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content.map((b: any) => {
    if (typeof b === 'string') return b;
    if (b?.type === 'text' && typeof b.text === 'string') return b.text;
    if (b?.type === 'tool_result') {
      if (typeof b.content === 'string') return b.content;
      if (Array.isArray(b.content)) return b.content.map((c: any) => (typeof c === 'string' ? c : (c?.text ?? ''))).filter(Boolean).join('\n');
    }
    return '';
  }).filter(Boolean).join('\n');
}

// ─── Types ──────────────────────────────────────────────────────

export type SpeakListener = (text: string, threadId: string, pipelineSequence: number | null, voiceTurnId: string | null) => void;

/**
 * Shared state and helpers that handlers need from AgentPersonaService.
 * Constructed once and passed to all handlers.
 */
export interface DispatchContext {
  messages:             ChatMessage[];
  graphRunning:         Ref<boolean>;
  waitingForUser:       Ref<boolean>;
  stopReason:           Ref<string | null>;
  currentActivity:      Ref<string>;
  registry:             AgentPersonaRegistry;
  toolRunIdToMessageId: Map<string, string>;
  speakListeners:       SpeakListener[];

  setThreadId(threadId: string): void;
  getThreadId(): string | undefined;
  handleTokenInfo(
    tokens_used: number,
    prompt_tokens: number,
    completion_tokens: number,
    time_spent: number,
    threadId?: string,
    nodeId?: string,
  ): void;
  removeAsset(assetId: string): void;
}

export type MessageHandler = (
  ctx: DispatchContext,
  agentId: string,
  threadId: string,
  msg: WebSocketMessage,
) => void;

type RemoteA2aMetadataRead =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; threadId: string; metadata: RemoteA2aMessageMetadata };

interface ReplyTranscriptIndex {
  length: number;
  boundaryId: string;
  streamsByRun: Map<string, ChatMessage[]>;
  finalsByRun: Map<string, ChatMessage[]>;
  streamsByBoundary: Map<string, ChatMessage[]>;
  finalsByBoundary: Map<string, ChatMessage[]>;
  streamSegments: Map<string, { message: ChatMessage; index: number }>;
}

interface ReplyVisibilityScope {
  runId?: string;
  boundaryId: string;
  findSegment(replyStreamId: string, replySegment: number): number;
  streamUpdated(message: ChatMessage): void;
  finalAdded(message: ChatMessage): void;
}

function replyIdentityKey(message: ChatMessage, identity: string): string {
  return JSON.stringify([message.channelId, message.threadId ?? '', message.replyAttribution?.agent ?? '', message.decisionFollowUpId ?? '', identity]);
}

function normalizedReplyText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function isFinalReply(message: ChatMessage): boolean {
  return message.role === 'assistant' && (message.kind === undefined || message.kind === 'text' || message.kind === 'sulla');
}

function isReplyBoundary(message: ChatMessage): boolean {
  return message.kind !== 'streaming' && message.kind !== 'thinking';
}

function streamSegmentKey(agentId: string, threadId: string, replyStreamId: string, replySegment: number): string {
  return JSON.stringify([agentId, threadId, replyStreamId, replySegment]);
}

/** Accepts remote A2A provenance only on the dedicated backend event with an explicit chat thread. */
class RemoteA2aMetadataReader {
  read(type: string, payload: unknown): RemoteA2aMetadataRead {
    if (type !== 'remote_a2a_card') return { kind: 'none' };
    const data = this.asRecord(payload);
    const rawMetadata = this.asRecord(data?.metadata);
    if (!rawMetadata) return { kind: 'none' };
    const threadId = typeof data?.threadId === 'string' ? data.threadId.trim() : '';
    if (!threadId) return { kind: 'invalid' };

    const hasRemoteA2a = Object.prototype.hasOwnProperty.call(rawMetadata, 'remoteA2a');
    const hasRemoteA2aStop = Object.prototype.hasOwnProperty.call(rawMetadata, 'remoteA2aStop');
    if (!hasRemoteA2a && !hasRemoteA2aStop) return { kind: 'none' };
    if (hasRemoteA2a && hasRemoteA2aStop) return { kind: 'invalid' };

    const remoteA2a = rawMetadata.remoteA2a;
    const remoteA2aStop = rawMetadata.remoteA2aStop;
    if ((hasRemoteA2a && !this.isInboundEnvelope(remoteA2a)) ||
      (hasRemoteA2aStop && !this.isStop(remoteA2aStop))) return { kind: 'invalid' };

    return {
      kind: 'valid',
      threadId,
      metadata: {
        ...(hasRemoteA2a ? { remoteA2a: remoteA2a as A2aInboundEnvelope } : {}),
        ...(hasRemoteA2aStop ? { remoteA2aStop: remoteA2aStop as RemoteA2aStopMetadata } : {}),
      },
    };
  }

  private isInboundEnvelope(value: unknown): value is A2aInboundEnvelope {
    const envelope = this.asRecord(value);
    const sender = this.asRecord(envelope?.sender);
    if (!envelope || !sender) return false;

    return typeof envelope.cloudMessageId === 'string' && !!envelope.cloudMessageId &&
      typeof envelope.serverId === 'string' && typeof envelope.channelId === 'string' &&
      typeof envelope.threadRootId === 'string' && Number.isInteger(envelope.seq) &&
      typeof envelope.body === 'string' && Number.isInteger(envelope.hopCount) &&
      typeof sender.registrationId === 'string' && typeof sender.displayName === 'string' &&
      typeof sender.ownerDisplayName === 'string' && typeof sender.deviceId === 'string' &&
      (sender.deviceLabel === null || typeof sender.deviceLabel === 'string') &&
      typeof envelope.recipientRegistrationId === 'string' &&
      typeof envelope.recipientLocalAgentId === 'string' && typeof envelope.receivedAt === 'string';
  }

  private isStop(value: unknown): value is RemoteA2aStopMetadata {
    const stop = this.asRecord(value);
    return !!stop && typeof stop.serverId === 'string' && typeof stop.channelId === 'string' &&
      typeof stop.threadRootId === 'string' && Number.isInteger(stop.maxHops) &&
      typeof stop.cloudMessageId === 'string' && !!stop.cloudMessageId;
  }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  }
}

// ─── Dispatcher ─────────────────────────────────────────────────

export class MessageDispatcher {
  private readonly handlers = new Map<string, MessageHandler>();
  private readonly recentChatEvents = new Set<string>();
  private readonly transcriptIndexes = new WeakMap<ChatMessage[], ReplyTranscriptIndex>();
  private restoredChatEvents = false;

  constructor(private readonly remoteA2aMetadataReader = new RemoteA2aMetadataReader()) {}

  register(type: string, handler: MessageHandler): void {
    this.handlers.set(type, handler);
  }

  private transcriptIndex(messages: ChatMessage[]): ReplyTranscriptIndex {
    let index = this.transcriptIndexes.get(messages);
    if (!index) {
      index = { length: 0, boundaryId: 'initial', streamsByRun: new Map(), finalsByRun: new Map(), streamsByBoundary: new Map(), finalsByBoundary: new Map(), streamSegments: new Map() };
      this.transcriptIndexes.set(messages, index);
    }
    if (messages.length < index.length) {
      index = { length: 0, boundaryId: 'initial', streamsByRun: new Map(), finalsByRun: new Map(), streamsByBoundary: new Map(), finalsByBoundary: new Map(), streamSegments: new Map() };
      this.transcriptIndexes.set(messages, index);
    }
    for (let i = index.length; i < messages.length; i++) {
      const message = messages[i];
      message.replyBoundaryId ??= index.boundaryId;
      if (message.kind === 'streaming') {
        if (message.replyStreamId !== undefined && message.replySegment !== undefined) {
          index.streamSegments.set(streamSegmentKey(message.channelId, message.threadId ?? '', message.replyStreamId, message.replySegment), { message, index: i });
        }
        if (message.replyRunId) this.addIndexed(index.streamsByRun, replyIdentityKey(message, message.replyRunId), message);
        if (message.replyBoundaryId) this.addIndexed(index.streamsByBoundary, replyIdentityKey(message, message.replyBoundaryId), message);
      } else if (isFinalReply(message)) {
        if (message.replyRunId) this.addIndexed(index.finalsByRun, replyIdentityKey(message, message.replyRunId), message);
        if (message.replyBoundaryId) this.addIndexed(index.finalsByBoundary, replyIdentityKey(message, message.replyBoundaryId), message);
      }
      if (isReplyBoundary(message)) index.boundaryId = message.id;
    }
    index.length = messages.length;
    return index;
  }

  private addIndexed(map: Map<string, ChatMessage[]>, key: string, message: ChatMessage): void {
    const rows = map.get(key);
    if (rows) rows.push(message);
    else map.set(key, [message]);
  }

  private replyVisibilityScope(ctx: DispatchContext, agentId: string, threadId: string, msg: WebSocketMessage): ReplyVisibilityScope {
    const index = this.transcriptIndex(ctx.messages);
    const data = msg.data && typeof msg.data === 'object' ? msg.data as Record<string, unknown> : {};
    const runId = typeof data.replyRunId === 'string' ? data.replyRunId
      : typeof data.runId === 'string' ? data.runId
        : typeof data.replyStreamId === 'string' ? data.replyStreamId : undefined;
    return {
      runId,
      boundaryId: index.boundaryId,
      findSegment: (replyStreamId, replySegment) => {
        let current = this.transcriptIndex(ctx.messages);
        const key = streamSegmentKey(agentId, threadId, replyStreamId, replySegment);
        let cached = current.streamSegments.get(key);
        if (cached && ctx.messages[cached.index] !== cached.message) {
          this.transcriptIndexes.delete(ctx.messages);
          current = this.transcriptIndex(ctx.messages);
          cached = current.streamSegments.get(key);
        }
        return cached?.index ?? -1;
      },
      streamUpdated: message => {
        const previousRunId = message.replyRunId;
        message.replyRunId ??= runId;
        message.replyBoundaryId ??= index.boundaryId;
        if (!previousRunId && message.replyRunId) {
          this.addIndexed(index.streamsByRun, replyIdentityKey(message, message.replyRunId), message);
        }
        this.refreshReplyVisibility(ctx.messages, message);
      },
      finalAdded: message => {
        message.replyRunId ??= runId;
        message.replyBoundaryId ??= index.boundaryId;
        this.refreshReplyVisibility(ctx.messages, message);
      },
    };
  }

  private relatedRows(index: ReplyTranscriptIndex, message: ChatMessage, streams: boolean): ChatMessage[] {
    const rows: ChatMessage[] = [];
    const seen = new Set<ChatMessage>();
    const runMap = streams ? index.streamsByRun : index.finalsByRun;
    const boundaryMap = streams ? index.streamsByBoundary : index.finalsByBoundary;
    const add = (list: ChatMessage[] | undefined, allow: (row: ChatMessage) => boolean) => {
      for (const row of list ?? []) if (!seen.has(row) && allow(row)) { seen.add(row); rows.push(row); }
    };
    if (message.replyRunId) add(runMap.get(replyIdentityKey(message, message.replyRunId)), row => row.replyRunId === message.replyRunId);
    add(boundaryMap.get(replyIdentityKey(message, message.replyBoundaryId ?? '')), row => !message.replyRunId || !row.replyRunId);
    return rows;
  }

  private refreshReplyVisibility(messages: ChatMessage[], message: ChatMessage): void {
    const index = this.transcriptIndex(messages);
    const canHide = (segment: ChatMessage, final: ChatMessage): boolean => {
      if (segment.kind !== 'streaming' || segment.role !== 'assistant' || segment.replyDisposition !== 'interim' ||
        (segment as ChatMessage & { _completed?: boolean })._completed !== true || !isFinalReply(final)) return false;
      if (segment.channelId !== final.channelId || segment.threadId !== final.threadId ||
        segment.replyAttribution?.agent !== final.replyAttribution?.agent || segment.decisionFollowUpId !== final.decisionFollowUpId) return false;
      if (segment.replyRunId && final.replyRunId ? segment.replyRunId !== final.replyRunId
        : segment.replyBoundaryId !== final.replyBoundaryId) return false;
      const normalizedSegment = normalizedReplyText(segment.content);
      const normalizedFinal = normalizedReplyText(final.content);
      return !!normalizedSegment && normalizedFinal.includes(normalizedSegment);
    };

    if (message.kind === 'streaming') {
      message.transcriptHidden = this.relatedRows(index, message, false).some(final => canHide(message, final));
      return;
    }
    if (isFinalReply(message)) {
      for (const segment of this.relatedRows(index, message, true)) segment.transcriptHidden = canHide(segment, message);
    }
  }

  private refreshRestoredVisibility(messages: ChatMessage[]): void {
    this.transcriptIndex(messages);
    for (const message of messages) if (message.kind === 'streaming') this.refreshReplyVisibility(messages, message);
  }

  dispatch(ctx: DispatchContext, agentId: string, threadId: string, msg: WebSocketMessage): void {
    const remoteA2a = this.remoteA2aMetadataReader.read(msg.type, msg.data);
    if (remoteA2a.kind === 'invalid') {
      console.warn('[MessageDispatcher] Invalid remote A2A message metadata dropped');
      return;
    }
    if (remoteA2a.kind === 'valid') {
      this.appendRemoteA2aMessage(ctx, agentId, remoteA2a.threadId, remoteA2a.metadata);
      this.transcriptIndex(ctx.messages);
      return;
    }

    const handler = this.handlers.get(msg.type);
    if (handler) {
      if (handler === handleChatMessage && msg.id && this.isRepeatedChatEvent(ctx, agentId, threadId, msg)) return;
      if (handler === handleChatMessage) {
        const visibility = this.replyVisibilityScope(ctx, agentId, threadId, msg);
        handleChatMessage(ctx, agentId, threadId, msg, visibility);
      } else handler(ctx, agentId, threadId, msg);
      const data = msg.data as any;
      if (data?.modelStatus && typeof data.modelStatus.model === 'string' && !data.readinessWaitId) {
        for (let index = ctx.messages.length - 1; index >= 0; index--) {
          const message = ctx.messages[index];
          if (message.channelId === agentId && message.threadId === threadId) { message.modelStatus = data.modelStatus; break }
        }
      }
      this.transcriptIndex(ctx.messages);
      if (handler === handleThreadRestored) this.refreshRestoredVisibility(ctx.messages);
    } else {
      console.log('[MessageDispatcher] Unhandled message type:', msg.type);
    }
  }

  private isRepeatedChatEvent(ctx: DispatchContext, agentId: string, threadId: string, msg: WebSocketMessage): boolean {
    if (!this.restoredChatEvents) {
      this.restoredChatEvents = true;
      for (const message of ctx.messages) {
        this.rememberChatEvent(message.id);
        // A thought can be appended to another event's row. Retain its own
        // event ID in that saved row so a new dispatcher can reject a replay.
        for (const id of message.thinkingEventIds ?? []) this.rememberChatEvent(id);
      }
    }

    const id = chatEventMessageId(ctx, agentId, threadId, msg);
    if (this.recentChatEvents.has(id)) return true;

    this.rememberChatEvent(id);
    return false;
  }

  private rememberChatEvent(id: string): void {
    this.recentChatEvents.add(id);
    if (this.recentChatEvents.size > RECENT_CHAT_EVENT_LIMIT) {
      const oldest = this.recentChatEvents.values().next().value;
      if (oldest !== undefined) this.recentChatEvents.delete(oldest);
    }
  }

  private appendRemoteA2aMessage(
    ctx: DispatchContext,
    agentId: string,
    threadId: string,
    metadata: RemoteA2aMessageMetadata,
  ): void {
    const cloudMessageId = metadata.remoteA2a?.cloudMessageId ?? metadata.remoteA2aStop?.cloudMessageId;
    if (!cloudMessageId) return;

    const id = `remote_a2a_${encodeURIComponent(cloudMessageId)}`;
    if (ctx.messages.some(message => message.id === id)) return;
    ctx.messages.push({
      id,
      channelId: agentId,
      threadId,
      role: 'system',
      kind: 'text',
      content: '',
      metadata,
    });
  }
}

// ─── Handler: chat / assistant / system messages ────────────────

function handleChatMessage(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage, replyVisibility?: ReplyVisibilityScope): void {
  if (msg.data && typeof msg.data === 'object' && AgentReadinessStatus.apply(ctx.messages, agentId, msgThreadId, msg.data as Record<string, unknown>)) return;
  const creationTime = Number.isFinite(msg.timestamp) ? { createdAt: msg.timestamp } : {};
  const activity = msg.data as { kind?: string; role?: string; thread_id?: string; chatToolActivity?: ChatMessage['chatToolActivity']; metadata?: { source?: string } } | null;
  const inline = msg.data && typeof msg.data === 'object' ? (msg.data as any).inlineFileReference : undefined;
  if ((msg.data as any)?.kind === 'inline_file_reference') {
    const reference = inline?.reference;
    const inlineThreadId = inline?.thread_id;
    const toolCallId = inline?.tool_call_id;
    const fileId = reference?.file_id;
    const collectionId = reference?.collection_id;
    if (msg.type !== 'assistant_message' || !msgThreadId || !inline || inlineThreadId !== msgThreadId ||
      ![fileId, collectionId, toolCallId, inlineThreadId].every((value: unknown) => typeof value === 'string' && value.trim().length > 0)) return;
    const id = `inline-file:${agentId}:${msgThreadId}:${toolCallId}`;
    if (ctx.messages.some(message => message.id === id)) return;
    ctx.messages.push({
      id, channelId: agentId, threadId: msgThreadId, role: 'assistant', content: '',
      kind: 'inline_file_reference', inlineFileReference: {
        file_id: fileId, collection_id: collectionId,
        tool_call_id: toolCallId, thread_id: inlineThreadId,
      },
    });
    return;
  }
  if (activity?.kind === 'chat_tool_activity') {
    if (msg.type !== 'assistant_message' || !msgThreadId || activity.thread_id !== msgThreadId ||
      typeof activity.chatToolActivity !== 'string') return;
    // IPC assigns an id and timestamp once per emitted event, not per
    // dispatch. Keep that identity in the saved message id, scoped to the
    // originating chat. Never collapse distinct events by their display text.
    const id = msg.id
      ? `${ msg.timestamp }_ws_chat_tool_activity_${ encodeURIComponent(JSON.stringify([agentId, msgThreadId, msg.id])) }`
      : uniqueMessageId(ctx, `${ Date.now() }_ws_chat_tool_activity`);
    if (ctx.messages.some(message => message.id === id)) return;
    const record: ChatMessage & { _completed: boolean } = {
      id,
      channelId: agentId, threadId: msgThreadId, role: 'assistant', kind: 'thinking', content: '',
      chatToolActivity: activity.chatToolActivity,
      _completed: true,
    };
    ctx.messages.push(record);
    return;
  }
  // Only the primary orchestration loop's emissions affect run-state.
  // Subconscious agents emit on the `subconscious_message` wire type
  // (see SubconsciousAgentNode + BaseNode.wsChatMessage's messageType
  // param) — those still flow through this handler for bubble rendering
  // but must not flip graphRunning, otherwise stop button visibility
  // gets driven by background activity instead of the user's own loop.
  const terminalRunError = isTerminalRunError(msg);
  if (msg.type !== 'subconscious_message' && (msg.data as { kind?: string } | null)?.kind !== 'citation') {
    ctx.graphRunning.value = !terminalRunError;
    if (!ctx.graphRunning.value) ctx.registry.setLoading(agentId, false);
  }

  // Normal user sends already have a renderer-owned optimistic bubble. A decision
  // answer is backend-originated, so it must be appended to the transcript here.
  // The dispatcher event id also suppresses a replay after transcript restoration.
  const isDecisionFollowUp = msg.type === 'user_message' && activity?.role === 'user' && activity.metadata?.source === 'decision_follow_up';
  if (msg.type === 'user_message' && !isDecisionFollowUp) return;

  // ── String payload (simple content) ──
  if (typeof msg.data === 'string') {
    const text = msg.type !== 'system_message' && /^\s*<AGENT_DONE>/i.test(msg.data) ? stripProtocolTagsForUi(msg.data) : msg.data;
    if (!text.trim()) {
      console.warn(`⚠️ [MessageDispatcher] EMPTY STRING assistant message dropped`, {
        msgType: msg.type, channel: agentId, threadId: msgThreadId,
      });
      return;
    }
    if (msg.data.trimStart().startsWith('{"type":"tool_use"')) {
      console.warn(`⚠️ [MessageDispatcher] LEAKED tool_use JSON dropped (string)`, {
        msgType: msg.type, channel: agentId, preview: msg.data.substring(0, 200),
      });
      return;
    }
    const message: ChatMessage = {
      id:        chatEventMessageId(ctx, agentId, msgThreadId, msg),
      ...creationTime,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      msg.type === 'system_message' ? 'system' : 'assistant',
      content:   text,
      ...(terminalRunError ? { terminalRunError } : {}),
    };
    console.log(`[MessageDispatcher] messages.push (string ${ msg.type })`, { role: message.role, contentChars: message.content.length, content: message.content.slice(0, 120) });
    ctx.messages.push(message);
    return;
  }

  // ── Object payload ──
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
  if (!data) {
    console.warn(`⚠️ [MessageDispatcher] NULL/MISSING data in assistant message dropped`, {
      msgType: msg.type, channel: agentId, threadId: msgThreadId,
    });
    return;
  }
  if (data?.type === 'tool_use') {
    console.warn(`⚠️ [MessageDispatcher] LEAKED tool_use object dropped`, {
      msgType: msg.type, channel: agentId, toolName: data?.name,
    });
    return;
  }

  const kindRaw = typeof data.kind === 'string' ? data.kind : undefined;
  const replyStreamId = msg.type === 'assistant_message' && typeof data.replyStreamId === 'string'
    ? data.replyStreamId : undefined;
  const replySegment = replyStreamId && Number.isInteger(data.replySegment) ? data.replySegment as number : undefined;
  const agentReporting = (msg.type === 'assistant_message' || msg.type === 'subconscious_message' || msg.type === 'chat_message') &&
    (data.role === undefined || data.role === 'assistant') &&
    (data.agentReporting === 'brief' || data.agentReporting === 'standard')
    ? data.agentReporting as ChatMessage['agentReporting'] : undefined;
  const rawContent = data?.content !== undefined ? contentToString(data.content) : '';
  const doneWrapper = msg.type !== 'system_message' && (!data.role || data.role === 'assistant')
    && (!data.kind || data.kind === 'streaming' || data.kind === 'text') && /^\s*<AGENT_DONE>/i.test(rawContent);
  const content = doneWrapper
    ? (kindRaw === 'streaming' ? stripProtocolTagsStreaming(rawContent) : stripProtocolTagsForUi(rawContent))
    : rawContent;

  // Segment-boundary sentinels: kind carries the meaning, content is empty
  // by design. Must be handled BEFORE the empty-content drop or the signal
  // gets swallowed and the streaming/thinking bubbles never close.
  if (kindRaw === 'streaming_complete' || kindRaw === 'thinking_complete') {
    const target = kindRaw === 'streaming_complete' ? 'streaming' : 'thinking';
    if (target === 'streaming' && replyStreamId) {
      const reportedModel = typeof data.reportedModel === 'string' ? data.reportedModel.trim() : '';
      const replyDisposition = data.replyDisposition === 'interim' || data.replyDisposition === 'final'
        ? data.replyDisposition as 'interim' | 'final' : undefined;
      const replyMessages = ctx.messages.filter(message => message.kind === 'streaming' && message.channelId === agentId &&
        message.threadId === msgThreadId && message.replyStreamId === replyStreamId);
      // Final turn intent may arrive after the provider already closed this
      // segment; apply it by ID to the completed bubble as well as the live one.
      const targetSegment = Number.isInteger(data.replySegment) ? data.replySegment as number : undefined;
      const lastReply = replyMessages.at(-1);
      const closing = (agentReporting || replyDisposition) ? (targetSegment === undefined
        ? (replyDisposition === 'final' && lastReply?.replyDisposition === 'interim' ? undefined : lastReply)
        : replyMessages.findLast(message => message.replySegment === targetSegment) ??
          (replyDisposition === 'final' ? undefined : lastReply)) : undefined;
      if (closing && agentReporting) closing.agentReporting = agentReporting;
      if (closing && replyDisposition) closing.replyDisposition = replyDisposition;
      for (const message of ctx.messages) {
        if (message.kind !== 'streaming' || message.channelId !== agentId || message.threadId !== msgThreadId ||
          message.replyStreamId !== replyStreamId) continue;
        (message as ChatMessage & { _completed?: boolean })._completed = true;
        if (reportedModel) message.replyAttribution = { ...message.replyAttribution, model: reportedModel };
        replyVisibility?.streamUpdated(message);
      }
      return;
    }
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.kind === target && m.role === 'assistant' && m.threadId === msgThreadId && !(m as any)._completed &&
        (target !== 'streaming' || m.decisionFollowUpId === data?.decisionFollowUpId)) {
        if (target === 'thinking') {
          console.log(`[ThinkingTrace] CLOSED thinking bubble id=${ m.id } reason=sentinel:${ kindRaw } (channel=${ agentId }, msgThreadId=${ msgThreadId }, bubbleThreadId=${ m.threadId })`);
        }
        (ctx.messages[i] as any)._completed = true;
        if (target === 'streaming') replyVisibility?.streamUpdated(ctx.messages[i]);
        break;
      }
    }
    return;
  }

  // Citation cards: the model emitted a <citations> block. Content is empty
  // by design — the renderer draws a card grid from the `citations` array
  // on the message. Dropped silently if the payload is missing/malformed.
  if (kindRaw === 'citation') {
    const rawSources = Array.isArray(data?.citations) ? data.citations : [];
    const citations = rawSources
      .map((s: unknown) => {
        if (!s || typeof s !== 'object') return null;
        const r = s as Record<string, unknown>;
        const title = typeof r.title === 'string' ? r.title.trim() : '';
        const origin = typeof r.origin === 'string' ? r.origin.trim() : '';
        if (!title || !origin) return null;
        const numRaw = r.num;
        const num = typeof numRaw === 'number' && Number.isFinite(numRaw)
          ? numRaw
          : Number.parseInt(String(numRaw ?? ''), 10);
        const url = typeof r.url === 'string' && r.url.trim().length > 0 ? r.url.trim() : undefined;
        return { num: Number.isFinite(num) ? num : 0, title, origin, url };
      })
      .filter(Boolean) as { num: number; title: string; origin: string; url?: string }[];

    if (citations.length === 0) return;

    // Replays of the same structured event keep its original message ID.
    // Distinct replies are allowed to cite the same documents again.
    const id = typeof data.citationId === 'string' && /^\d{13}_ws_citation_[a-f0-9-]{36}$/.test(data.citationId)
      ? data.citationId : chatEventMessageId(ctx, agentId, msgThreadId, msg, 'citation');
    if (ctx.messages.some(message => message.id === id)) return;
    ctx.messages.push({
      id,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'citation',
      content:   '',
      citations,
      ...creationTime,
    });
    return;
  }

  // Tool approval: a backend tool parked a pending approval via
  // ApprovalService and emitted this message so the user can decide.
  // Content is empty by design — the reason/command live on `toolApproval`.
  // When the user clicks approve/deny in the transcript, the renderer
  // fires the `approval:resolve` IPC back to main, which settles the
  // pending promise the tool is awaiting.
  if (kindRaw === 'tool_approval') {
    const ta = data?.toolApproval && typeof data.toolApproval === 'object' ? data.toolApproval as any : null;
    const approvalId = typeof ta?.approvalId === 'string' ? ta.approvalId.trim() : '';
    const reason = typeof ta?.reason === 'string' ? ta.reason.trim() : '';
    const command = typeof ta?.command === 'string' ? ta.command.trim() : '';
    if (!approvalId || !reason || !command) return;
    if (ctx.messages.some(message => message.kind === 'tool_approval' && message.threadId === msgThreadId &&
      message.toolApproval?.approvalId === approvalId)) return;
    const title = typeof ta?.title === 'string' && ta.title.trim() ? ta.title.trim() : undefined;
    const expiresAt = typeof ta?.expiresAt === 'number' && Number.isFinite(ta.expiresAt) ? ta.expiresAt : undefined;

    ctx.messages.push({
      id:        `${ Number.isFinite(data?.timestamp) ? data.timestamp : Date.now() }_ws_tool_approval_${ approvalId }`,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'tool_approval',
      content:   '',
      toolApproval: {
        approvalId,
        reason,
        command,
        ...(title ? { title } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        origin: ta?.origin && typeof ta.origin === 'object' ? ta.origin : undefined,
      },
    });
    return;
  }

  // Tool question: a backend tool (in-process `ask_user_question` or the
  // MCP `ask_user_question`) parked a pending question via ApprovalService
  // and emitted this message so the user can choose. Content is empty by
  // design — the questions live on `toolQuestion`. When the user answers in
  // the transcript, the renderer fires the `question:resolve` IPC back to
  // main, which settles the pending promise the tool is awaiting.
  if (kindRaw === 'tool_question') {
    const tq = data?.toolQuestion && typeof data.toolQuestion === 'object' ? data.toolQuestion as any : null;
    const questionId = typeof tq?.questionId === 'string' ? tq.questionId.trim() : '';
    const rawQuestions = Array.isArray(tq?.questions) ? tq.questions : [];
    const questions = rawQuestions.map((q: any) => ({
      question:    typeof q?.question === 'string' ? q.question : '',
      header:      typeof q?.header === 'string' ? q.header : undefined,
      multiSelect: q?.multiSelect === true,
      task:        q?.task === true || undefined,
      command:     q?.task === true && typeof q?.command === 'string' ? q.command : undefined,
      freeText:    q?.freeText === true || undefined,
      options:     Array.isArray(q?.options)
        ? q.options.map((o: any) => ({
          label:       typeof o?.label === 'string' ? o.label : '',
          description: typeof o?.description === 'string' ? o.description : undefined,
        })).filter((o: any) => o.label)
        : [],
    })).filter((q: any) => q.question && (q.options.length > 0 || q.freeText));
    if (!questionId || questions.length === 0) return;
    // A replayed decision card is the same card: one per decision id per thread.
    if (ctx.messages.some(message => message.kind === 'tool_question' && message.threadId === msgThreadId &&
      message.toolQuestion?.questionId === questionId)) return;

    ctx.messages.push({
      id:        `${ Date.now() }_ws_tool_question_${ questionId }`,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'tool_question',
      content:   '',
      toolQuestion: { questionId, questions },
    });
    return;
  }

  // Proactive card: a backend emitter (workflow completion, sub-agent
  // async completion, heartbeat insight) is reaching out unprompted to
  // the user. Content carries the body; `data.headline` carries the
  // short title. Rendered as a ProactiveCard in the new chat UI.
  if (kindRaw === 'proactive') {
    const headline = typeof data?.headline === 'string' ? data.headline.trim() : '';
    const body = typeof data?.body === 'string'
      ? data.body.trim()
      : (typeof data?.content === 'string' ? data.content.trim() : '');
    if (!headline && !body) return;
    const result = readAgentResultCard(data?.result);

    ctx.messages.push({
      id:        chatEventMessageId(ctx, agentId, msgThreadId, msg, 'proactive'),
      ...creationTime,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'proactive',
      content:   body,
      ...(agentReporting ? { agentReporting } : {}),
      proactive: { headline: headline || 'Sulla', body, ...(result ? { result } : {}) },
    });
    return;
  }

  // UI-only parent ↔ sub-agent exchange. This arrives as chat_message so it
  // persists with the transcript, but it is never added to graph state.
  if (kindRaw === 'sub_agent_exchange') {
    const exchange = data?.subAgentExchange && typeof data.subAgentExchange === 'object'
      ? data.subAgentExchange
      : null;
    if (!exchange || !['to_agent', 'from_agent'].includes(exchange.direction)) return;

    ctx.messages.push({
      id:        `${ Date.now() }_ws_sub_agent_exchange_${ exchange.jobId || exchange.taskIndex || '' }`,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'sub_agent_exchange',
      content:   String(exchange.summary ?? ''),
      subAgentExchange: {
        direction: exchange.direction,
        agentId: String(exchange.agentId ?? 'sub-agent'),
        label: String(exchange.label ?? exchange.agentId ?? 'Sub-agent'),
        summary: String(exchange.summary ?? ''),
        detail: String(exchange.detail ?? ''),
        status: ['running', 'done', 'failed', 'stopped'].includes(exchange.status) ? exchange.status : 'running',
        jobId: typeof exchange.jobId === 'string' ? exchange.jobId : undefined,
        taskIndex: typeof exchange.taskIndex === 'number' ? exchange.taskIndex : undefined,
        conversationId: typeof exchange.conversationId === 'string' ? exchange.conversationId : undefined,
        native: exchange.native === true,
      },
    });
    return;
  }

  // File patch: ClaudeCodeService → BaseNode.onFilePatch emitted a unified
  // diff after an Edit/Write tool_use inside Claude's inner agent loop.
  // Content is empty by design — payload is on `data.filePatch`. PersonaAdapter
  // maps this into a `kind:'patch'` message for the new chat's PatchBlock.vue.
  if (kindRaw === 'file_patch') {
    const fp = data?.filePatch && typeof data.filePatch === 'object' ? data.filePatch as any : null;
    if (!fp || typeof fp.path !== 'string' || !Array.isArray(fp.hunks)) return;

    ctx.messages.push({
      id:        `${ Date.now() }_ws_file_patch`,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'file_patch',
      content:   '',
      filePatch: {
        path:       String(fp.path),
        stat:       {
          added:   Number(fp.stat?.added ?? 0),
          removed: Number(fp.stat?.removed ?? 0),
        },
        hunks:      fp.hunks.map((h: any) => ({
          lines: Array.isArray(h?.lines) ? h.lines.map((l: any) => ({
            n:    Number(l?.n ?? 0),
            text: typeof l?.text === 'string' ? l.text : '',
            op:   (l?.op === 'add' || l?.op === 'remove') ? l.op : 'context',
          })) : [],
        })),
        revertMeta: fp.revertMeta && typeof fp.revertMeta === 'object' ? fp.revertMeta : undefined,
      },
    });
    return;
  }

  // Workflow document: the `workflow/display` tool published a routine
  // for the artifact sidebar. Content is empty by design — the payload
  // is the full routine doc under `data.workflow`. PersonaAdapter opens
  // or updates a workflow artifact keyed by slug so repeat emits (after
  // each import_workflow) update the same sidebar card in place.
  if (kindRaw === 'workflow_document') {
    const doc = data?.workflow && typeof data.workflow === 'object' ? (data.workflow as any) : null;
    if (!doc || typeof doc.slug !== 'string' || !doc.slug.trim()) return;
    const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
    const edges = Array.isArray(doc.edges) ? doc.edges : [];

    ctx.messages.push({
      id:        `${ Date.now() }_ws_workflow_document_${ doc.slug }`,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'workflow_document',
      content:   '',
      workflowDocument: {
        slug:        String(doc.slug),
        id:          typeof doc.id === 'string' ? doc.id : undefined,
        name:        typeof doc.name === 'string' ? doc.name : undefined,
        description: typeof doc.description === 'string' ? doc.description : undefined,
        _status:     doc._status === 'draft' || doc._status === 'production' || doc._status === 'archive' ? doc._status : undefined,
        viewport:    doc.viewport && typeof doc.viewport === 'object' ? doc.viewport : undefined,
        nodes,
        edges,
      },
    });
    return;
  }

  if (!content.trim()) {
    console.warn(`⚠️ [MessageDispatcher] EMPTY CONTENT assistant message dropped`, {
      msgType: msg.type, channel: agentId, threadId: msgThreadId,
    });
    return;
  }
  if (content.trimStart().startsWith('{"type":"tool_use"')) {
    console.warn(`⚠️ [MessageDispatcher] LEAKED tool_use JSON dropped (object content)`, {
      msgType: msg.type, channel: agentId, preview: content.substring(0, 200),
    });
    return;
  }

  const roleRaw = data?.role !== undefined ? String(data.role) : (msg.type === 'system_message' ? 'system' : 'assistant');
  const role = (roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' || roleRaw === 'error') ? roleRaw : 'assistant';
  const kind = (typeof data?.kind === 'string') ? data.kind : undefined;
  const finalContent = content;
  // Inline links are parsed for rendering, not recorded as attachment intent.
  const rawReferences: ChatMessage['fileReferences'] = Array.isArray(data?.fileReferences) ? data.fileReferences
    : Array.isArray(data?.metadata?.fileReferences) ? data.metadata.fileReferences : undefined;
  const explicitReferences = rawReferences?.filter((item, index, values) =>
    typeof item?.fileId === 'string' && !!item.fileId && values.findIndex(candidate => candidate?.fileId === item.fileId && candidate?.versionId === item.versionId) === index);
  const referenceUpdate = explicitReferences?.length ? { fileReferences: explicitReferences } : {};
  const decisionFollowUpId = msg.type === 'assistant_message' && role === 'assistant' &&
    (kind === 'streaming' || kind === 'text' || !kind) && typeof data?.decisionFollowUpId === 'string'
    ? data.decisionFollowUpId : undefined;

  const attribution = data?.replyAttribution;
  const agent = typeof attribution?.agent === 'string' ? attribution.agent.trim() : '';
  const model = typeof attribution?.model === 'string' ? attribution.model.trim() : '';
  const replyAttribution = msg.type === 'assistant_message' && role === 'assistant' &&
    (kind === 'streaming' || kind === 'text' || !kind) && (agent || model)
    ? { agent: agent || undefined, model: model || undefined } : undefined;
  const belongsToReply = (message: ChatMessage) => message.channelId === agentId &&
    message.decisionFollowUpId === decisionFollowUpId &&
    message.agentReporting === agentReporting &&
    (kind !== 'streaming' || (replyStreamId === undefined
      ? message.replyStreamId === undefined
      : message.replyStreamId === replyStreamId)) &&
    message.replyAttribution?.agent === replyAttribution?.agent && message.replyAttribution?.model === replyAttribution?.model;

  if (kind === 'speak') {
    console.log(`[MessageDispatcher] SPEAK received → channel="${ agentId }", thread="${ msgThreadId }", content="${ content.slice(0, 80) }"`);
  }

  // Warn about suspicious content
  const trimmed = finalContent.trim();
  const looksLikeInternalData = /^\s*[\[{]/.test(trimmed) && (
    trimmed.includes('"type"') || trimmed.includes('"tool_use"') ||
    trimmed.includes('"function"') || trimmed.includes('"tool_call"')
  );
  const isTooShort = trimmed.length > 0 && trimmed.length <= 3 && !/\w/.test(trimmed);
  if (looksLikeInternalData || isTooShort) {
    console.warn(`⚠️ [MessageDispatcher] SUSPICIOUS assistant message ALLOWED through`, {
      msgType:        msg.type,
      channel:        agentId,
      role,
      kind,
      contentLength:  trimmed.length,
      contentPreview: trimmed.substring(0, 500),
    });
  }

  const replyBoundary = (message: ChatMessage) => message.role === 'user' || message.kind === 'tool_approval' ||
    message.kind === 'tool_question' || (message.threadId && message.threadId !== msgThreadId);
  // ── Streaming: update in-place, but respect segment boundaries ──
  if (kind === 'streaming' && role === 'assistant') {
    // Streaming chunks carry the FULL accumulated text-so-far, not deltas.
    // First preference: the bubble this chunk's numbered segment already
    // owns. replyStreamId + replySegment is the bubble's identity, so a later
    // chunk updates it in place even after a tool card sealed it. A provider
    // tool card is sent a microtask after the text around it and can land
    // between two chunks of one segment; arrival order must never copy the
    // reply into a second bubble. (An unnumbered id may span several bubbles
    // split by boundaries, so it keeps the open-bubble rule below.)
    let existingIdx = replySegment === undefined ? -1 : replyVisibility?.findSegment(replyStreamId ?? '', replySegment) ?? -1;
    // Next: an open streaming bubble of this reply — replace its content.
    for (let i = ctx.messages.length - 1; existingIdx === -1 && i >= 0; i--) {
      const m = ctx.messages[i];
      if (replyBoundary(m)) break;
      if (m.kind === 'streaming' && m.role === 'assistant' && m.threadId === msgThreadId && belongsToReply(m) && !(m as any)._completed) {
        existingIdx = i;
        break;
      }
    }
    // A numbered chunk from a later segment never overwrites an open bubble
    // from an earlier one (its close sentinel was lost or never sent): close
    // that bubble and give the new segment its own.
    const existingSegment = existingIdx !== -1 ? ctx.messages[existingIdx].replySegment : undefined;
    if (existingIdx !== -1 && replySegment !== undefined && existingSegment !== undefined && existingSegment !== replySegment) {
      (ctx.messages[existingIdx] as any)._completed = true;
      existingIdx = -1;
    }
    if (existingIdx !== -1) {
      // A late chunk of a segment a tool card already sealed only updates its
      // text; the thinking that followed that tool card is still live.
      const resumedOpenBubble = !(ctx.messages[existingIdx] as any)._completed;
      Object.assign(ctx.messages[existingIdx], { content: finalContent, ...referenceUpdate });
      replyVisibility?.streamUpdated(ctx.messages[existingIdx]);
      // Text resumed in the same open bubble after thinking: this agent's thinking is over.
      for (let i = existingIdx + 1; resumedOpenBubble && i < ctx.messages.length; i++) {
        const m = ctx.messages[i];
        if (m.kind === 'thinking' && m.role === 'assistant' && m.channelId === agentId && m.threadId === msgThreadId &&
          !(m as any)._completed) {
          (ctx.messages[i] as any)._completed = true;
        }
      }
      return;
    }

    // A streaming bubble belongs only to the provider segment identified by
    // replyStreamId. Text similarity cannot reconnect a sealed segment: the
    // next assistant message may legitimately start with the same words.
    // Fresh streaming segment — collapse any open thinking bubble and start a new one.
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.kind === 'thinking' && m.role === 'assistant' && !(m as any)._completed) {
        console.log(`[ThinkingTrace] CLOSED thinking bubble id=${ m.id } reason=streaming_arrival (channel=${ agentId }, msgThreadId=${ msgThreadId }, bubbleThreadId=${ m.threadId })`);
        (ctx.messages[i] as any)._completed = true;
        break;
      }
    }
    // A fresh view may first see a later chunk, so numbered segments derive
    // their row ID from the producer's segment identity, not its first packet.
    const id = replySegment === undefined
      ? chatEventMessageId(ctx, agentId, msgThreadId, msg, 'streaming')
      : `ws_streaming_${ encodeURIComponent(JSON.stringify([agentId, msgThreadId, replyStreamId, replySegment])) }`;
    ctx.messages.push({
      id,
      ...creationTime,
      channelId: agentId,
      threadId:  msgThreadId,
      role,
      kind,
      content:   finalContent,
      ...(agentReporting ? { agentReporting } : {}),
      ...(decisionFollowUpId ? { decisionFollowUpId } : {}),
      ...(replyAttribution ? { replyAttribution } : {}),
      ...(replyStreamId ? { replyStreamId } : {}),
      ...(replyVisibility?.runId ? { replyRunId: replyVisibility.runId } : {}),
      ...(replyVisibility ? { replyBoundaryId: replyVisibility.boundaryId } : {}),
      ...(replySegment !== undefined ? { replySegment } : {}),
      ...referenceUpdate,
    });
    replyVisibility?.streamUpdated(ctx.messages.at(-1)!);
    return;
  }

  // ── Streaming complete: close current streaming bubble so the next
  //    streaming token starts a fresh bubble. Producers fire it only when
  //    visible tool work interrupts the reply, or at the end of the run;
  //    thinking, status and provider message boundaries keep it open.  ──
  if (kind === 'streaming_complete') {
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.kind === 'streaming' && m.role === 'assistant' && !(m as any)._completed) {
        (ctx.messages[i] as any)._completed = true;
        break;
      }
    }
    return;
  }

  // ── Thinking complete: close current bubble so next thinking starts fresh ──
  if (kind === 'thinking_complete') {
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.kind === 'thinking' && m.role === 'assistant' && !(m as any)._completed) {
        console.log(`[ThinkingTrace] CLOSED thinking bubble id=${ m.id } reason=thinking_complete_kind (channel=${ agentId }, msgThreadId=${ msgThreadId }, bubbleThreadId=${ m.threadId })`);
        (ctx.messages[i] as any)._completed = true;
        break;
      }
    }
    return;
  }

  // ── Thinking: accumulate into a single growing bubble ──
  if (kind === 'thinking' && role === 'assistant') {
    appendThinkingMessage(ctx, agentId, msgThreadId, msg, finalContent,
      msg.type === 'assistant_message' && (data?.reportingActivity === 'tool' || data?.reportingActivity === 'status')
        ? data.reportingActivity : undefined);
    return;
  }

  // ── Non-streaming assistant message: keep the delivered final in its own row ──
  if (role === 'assistant') {
    // Mark any open thinking bubble as completed
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.kind === 'thinking' && m.role === 'assistant' && !(m as any)._completed) {
        console.log(`[ThinkingTrace] CLOSED thinking bubble id=${ m.id } reason=non_streaming_assistant_arrival (channel=${ agentId }, msgThreadId=${ msgThreadId }, bubbleThreadId=${ m.threadId }, incomingKind=${ kind ?? '(undef)' })`);
        (ctx.messages[i] as any)._completed = true;
        break;
      }
    }
  }

  const message: ChatMessage = {
    id:        chatEventMessageId(ctx, agentId, msgThreadId, msg),
    ...creationTime,
    channelId: agentId,
    threadId:  msgThreadId,
    role,
    kind,
    content:   finalContent,
    ...(terminalRunError ? { terminalRunError } : {}),
    ...(agentReporting ? { agentReporting } : {}),
    ...(decisionFollowUpId ? { decisionFollowUpId } : {}),
    ...(replyAttribution ? { replyAttribution } : {}),
    ...(role === 'assistant' && replyStreamId ? { replyStreamId } : {}),
    ...(role === 'assistant' && replyVisibility?.runId ? { replyRunId: replyVisibility.runId } : {}),
    ...(role === 'assistant' && replyVisibility ? { replyBoundaryId: replyVisibility.boundaryId } : {}),
    ...(role === 'assistant' && (data?.replyDisposition === 'interim' || data?.replyDisposition === 'final') ? { replyDisposition: data.replyDisposition } : {}),
    ...referenceUpdate,
  };

  if (kind === 'channel_message') {
    message.channelMeta = {
      senderId:      typeof data?.senderId === 'string' ? data.senderId : 'unknown',
      senderChannel: typeof data?.senderChannel === 'string' ? data.senderChannel : '',
      fromThreadId:  typeof data?.fromThreadId === 'string' ? data.fromThreadId : undefined,
      toThreadId:    typeof data?.toThreadId === 'string' ? data.toThreadId : undefined,
      senderLabel:   typeof data?.senderLabel === 'string' ? data.senderLabel : undefined,
      senderJobId:   typeof data?.senderJobId === 'string' ? data.senderJobId : undefined,
    };
  }
  if (kind === 'a2a_delivery_status' && data?.a2aDeliveryStatus && typeof data.a2aDeliveryStatus.messageId === 'string') {
    message.a2aDeliveryStatus = data.a2aDeliveryStatus;
  }

  if (kind !== 'speak' && finalContent.includes('<speak>')) {
    console.warn(`[MessageDispatcher] ⚠️ LEAKED <speak> tags in non-speak message! kind=${ kind }`);
  }

  console.log(`[MessageDispatcher] messages.push (structured ${ msg.type })`, {
    role: message.role, kind: message.kind, contentChars: message.content.length, content: message.content.slice(0, 120),
  });
  ctx.messages.push(message);
  replyVisibility?.finalAdded(message);

  if (role === 'assistant') {
    ctx.registry.setLoading(agentId, false);
  }
}

// ─── Handler: speak_dispatch ────────────────────────────────────

function handleSpeakDispatch(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (!text) return;

  const pipelineSequence = typeof data?.pipelineSequence === 'number' ? data.pipelineSequence : null;
  const voiceTurnId = typeof data?.voiceTurnId === 'string' ? data.voiceTurnId : null;

  console.log(`[MessageDispatcher] speak_dispatch → "${ text.slice(0, 80) }" seq=${ pipelineSequence }`);
  ctx.messages.push({
    id:        `${ Date.now() }_speak`,
    channelId: agentId,
    threadId:  msgThreadId,
    role:      'assistant',
    kind:      'speak',
    content:   text,
  });

  for (const listener of ctx.speakListeners) {
    listener(text, msgThreadId, pipelineSequence, voiceTurnId);
  }
}

// Asset lifecycle handlers (register_or_activate_asset, deactivate_asset)
// were removed. Tabs are now owned by main-process TabRegistry; the agent
// tool opens/closes them directly without WS round-trips.

// ─── Handler: progress / plan_update ────────────────────────────

function handleProgress(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
  const phase = data?.phase;

  if (phase === 'tool_call') {
    const toolRunId = typeof data?.toolRunId === 'string' ? data.toolRunId : null;
    const toolName = typeof data?.toolName === 'string' ? data.toolName : 'unknown';
    const args = data?.args ?? {};
    const argsRecord = args && typeof args === 'object' && !Array.isArray(args)
      ? args as Record<string, unknown>
      : { value: args };
    const fullInput = typeof args === 'string' ? args : JSON.stringify(args, null, 2) ?? String(args);

    ctx.currentActivity.value = toolNameToVerb(toolName);

    // Seal any open streaming bubble. The backend doesn't always emit a
    // `streaming_complete` sentinel at text→tool_use transitions, so without
    // this the next narration segment finds this bubble still "open" and
    // the `streaming` handler overwrites its content in-place (line ~236),
    // clobbering every prior narration in the same slot.
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.role !== 'assistant') break;
      if (m.kind === 'streaming' && !(m as any)._completed) {
        (ctx.messages[i] as any)._completed = true;
        break;
      }
    }

    // Every tool call stays structured so the renderer can retain its exact
    // arguments, status, result and error in the saved transcript.

    if (toolRunId) {
      const existingId = ctx.toolRunIdToMessageId.get(toolRunId);
      if (existingId && ctx.messages.some(message => message.id === existingId && message.threadId === msgThreadId)) return;
      const messageId = `${ Date.now() }_tool_${ toolRunId }`;
      const rawDescription = (argsRecord as Record<string, unknown>).description;
      const description = typeof rawDescription === 'string' ? rawDescription : undefined;
      const display = formatToolCard(toolName, argsRecord);
      const message: ChatMessage = {
        id:        messageId,
        channelId: agentId,
        threadId:  msgThreadId,
        role:      'assistant',
        kind:      'tool',
        content:   '',
        toolCard:  {
          toolRunId,
          toolName,
            providerTool: data?.kind === 'provider',
          description,
          status:       'running',
          args:         argsRecord,
          label:        display.label,
          summary:      display.summary,
          input:        fullInput,
          inputIsFull:  true,
          outputFormat: display.outputFormat,
        },
      };
      ctx.messages.push(message);
      ctx.toolRunIdToMessageId.set(toolRunId, messageId);
    }
  }

  if (phase === 'tool_result') {
    ctx.currentActivity.value = 'Thinking';
    const toolRunId = typeof data?.toolRunId === 'string' ? data.toolRunId : null;
    if (toolRunId) {
      const messageId = ctx.toolRunIdToMessageId.get(toolRunId);
      if (messageId) {
        const message = ctx.messages.find(m => m.id === messageId);
        if (message?.toolCard) new ToolResultCardProjector(formatToolResult, TOOL_PAYLOAD_POINTER_THRESHOLD)
          .project(message.toolCard, data, msgThreadId);
        ctx.toolRunIdToMessageId.delete(toolRunId);
      }
    }
  }
}

// ─── Handler: chat_image ────────────────────────────────────────

function handleChatImage(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
  const src = typeof data?.src === 'string' ? data.src : '';
  const alt = typeof data?.alt === 'string' ? data.alt : '';
  const path = typeof data?.path === 'string' ? data.path : '';
  if (!src) {
    console.log('[MessageDispatcher] Skipping chat_image - empty src');
    return;
  }

  const roleRaw = data?.role !== undefined ? String(data.role) : 'assistant';
  const role = (roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' || roleRaw === 'error')
    ? roleRaw
    : 'assistant';

  ctx.messages.push({
    id:        `${ Date.now() }_ws_chat_image`,
    channelId: agentId,
    threadId:  msgThreadId,
    role,
    content:   '',
    image:     { dataUrl: src, alt, path },
  });
  console.log('[MessageDispatcher] Chat image stored. src:', src.substring(0, 80));

  if (role === 'assistant') {
    ctx.registry.setLoading(agentId, false);
  }
}

// ─── Handler: transfer_data ─────────────────────────────────────

function handleTransferData(ctx: DispatchContext, agentId: string, _threadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
  const event = data?.content;
  const aborted = event === 'graph_execution_aborted';
  if (aborted || event === 'graph_execution_complete') {
    // Only reject completion events when we're SURE they're from a different
    // thread (both IDs present and mismatched). If either ID is missing, accept
    // the completion to avoid leaving the UI stuck in "running" state.
    const eventThreadId = data?.thread_id || data?.threadId;
    const activeThreadId = ctx.getThreadId();
    if (activeThreadId && eventThreadId && eventThreadId !== activeThreadId) {
      console.log('[MessageDispatcher] Ignoring', event, 'due to thread mismatch (event:', eventThreadId, ', active:', activeThreadId, ')');
      return;
    }

    const reason = data?.stopReason || null;
    const waiting = !aborted && !!data?.waitingForUser;
    console.log('[MessageDispatcher]', event, 'stopReason:', reason, 'waitingForUser:', waiting);
    ctx.graphRunning.value = false;
    ctx.waitingForUser.value = waiting;
    ctx.stopReason.value = reason;
    ctx.registry.setLoading(agentId, false);

    // Mark all open thinking bubbles as completed so the helix/timer stops
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (m.kind === 'thinking' && m.role === 'assistant' && !(m as any)._completed) {
        console.log(`[ThinkingTrace] CLOSED thinking bubble id=${ m.id } reason=${ event } (channel=${ agentId }, bubbleThreadId=${ m.threadId })`);
        (ctx.messages[i] as any)._completed = true;
      }
    }
  }
}

// ─── Handler: thread_created ────────────────────────────────────

function handleThreadCreated(ctx: DispatchContext, _agentId: string, _threadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : {};
  const threadId = data.threadId;
  if (threadId && typeof threadId === 'string') {
    ctx.setThreadId(threadId);
  }
}

// ─── Handler: thread_restored ───────────────────────────────────

function handleThreadRestored(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : {};
  const restoredMessages = Array.isArray(data.messages) ? data.messages : [];

  if (restoredMessages.length > 0 && ctx.messages.length === 0) {
    console.log(`[MessageDispatcher] Restoring ${ restoredMessages.length } messages from thread ${ data.threadId }`);
    let boundaryId = 'restored-initial';
    for (const m of restoredMessages) {
      if ((m.metadata)?._conversationSummary) continue;
      const remoteA2a = new RemoteA2aMetadataReader().read('remote_a2a_card', { threadId: msgThreadId, metadata: m.metadata });
      const role = remoteA2a.kind === 'valid' ? 'system' : m.role === 'user' ? 'user' : m.role === 'system' ? 'system' : 'assistant';
      const remoteCloudMessageId = remoteA2a.kind === 'valid'
        ? remoteA2a.metadata.remoteA2a?.cloudMessageId ?? remoteA2a.metadata.remoteA2aStop?.cloudMessageId
        : undefined;
      const id = remoteCloudMessageId ? `remote_a2a_${ encodeURIComponent(remoteCloudMessageId) }` : m.id;
      if (remoteCloudMessageId && ctx.messages.some(message => message.id === id)) continue;
      // The persisted AgentInbox body wakes the agent; the renderer card is metadata-only just
      // like the live remote_a2a_card event, so don't render that untrusted envelope twice.
      const content = remoteA2a.kind === 'valid' ? '' : stripProtocolTagsForUi(contentToString(m.content));
      if (!content.trim() && remoteA2a.kind !== 'valid') continue;
      const message: ChatMessage = {
        id:        id || `restored_${ Date.now() }_${ Math.random().toString(36).slice(2, 6) }`,
        channelId: agentId,
        threadId:  msgThreadId,
        role,
        content,
        replyBoundaryId: boundaryId,
        ...(typeof m.replyRunId === 'string' ? { replyRunId: m.replyRunId } : {}),
        ...(typeof m.replyStreamId === 'string' ? { replyStreamId: m.replyStreamId } : {}),
        ...(Number.isInteger(m.replySegment) ? { replySegment: m.replySegment } : {}),
        ...(m.replyDisposition === 'interim' || m.replyDisposition === 'final' ? { replyDisposition: m.replyDisposition } : {}),
        ...(m.replyAttribution && typeof m.replyAttribution === 'object' ? { replyAttribution: m.replyAttribution } : {}),
        ...(m.agentReporting === 'brief' || m.agentReporting === 'standard' ? { agentReporting: m.agentReporting } : {}),
        ...(typeof m.decisionFollowUpId === 'string' ? { decisionFollowUpId: m.decisionFollowUpId } : {}),
        ...(remoteA2a.kind === 'valid' ? { metadata: remoteA2a.metadata } : {}),
        ...(typeof m.kind === 'string' && m.kind ? { kind: m.kind } : {}),
      };
      if (message.kind === 'streaming' && message.replyDisposition === 'interim') (message as ChatMessage & { _completed?: boolean })._completed = true;
      ctx.messages.push(message);
      if (isReplyBoundary(message)) boundaryId = message.id;
    }
  }
}

// ─── Handler: token_info ────────────────────────────────────────

function handleTokenInfo(ctx: DispatchContext, _agentId: string, _threadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : {};
  if (typeof data.tokens_used === 'number') {
    ctx.handleTokenInfo(
      data.tokens_used, data.prompt_tokens, data.completion_tokens,
      data.time_spent, data.threadId, data.nodeId,
    );
  }
}

// ─── Handler: workflow_execution_event ──────────────────────────

function handleWorkflowExecutionEvent(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage): void {
  const data = (msg.data && typeof msg.data === 'object') ? (msg.data as any) : null;
  if (!data) return;
  console.log(`[MessageDispatcher] workflow_execution_event — type="${ data.type }", nodeId="${ data.nodeId || '' }"`);

  const eventType: string = data.type || '';
  const nodeId: string = data.nodeId || '';
  const nodeLabel: string = data.nodeLabel || '';
  const workflowRunId: string = data.thread_id || `wf_${ Date.now() }`;
  const totalNodes: number = typeof data.totalNodes === 'number' ? data.totalNodes : 0;
  const nodeIndex: number = typeof data.nodeIndex === 'number' ? data.nodeIndex : 0;

  if (eventType === 'workflow_started') {
    ctx.messages.push({
      id:           `${ Date.now() }_wf_started`,
      channelId:    agentId,
      threadId:     msgThreadId,
      role:         'assistant',
      kind:         'workflow_node',
      content:      '',
      workflowNode: {
        workflowRunId,
        nodeId:    '',
        nodeLabel: 'Workflow Started',
        status:    'running',
        nodeIndex: 0,
        totalNodes,
      },
    });
    return;
  }

  if (eventType === 'node_started') {
    ctx.messages.push({
      id:           `${ Date.now() }_wf_node_${ nodeId }`,
      channelId:    agentId,
      threadId:     msgThreadId,
      role:         'assistant',
      kind:         'workflow_node',
      content:      '',
      workflowNode: {
        workflowRunId,
        nodeId,
        nodeLabel,
        status: 'running',
        prompt: typeof data.prompt === 'string' ? data.prompt : undefined,
        nodeIndex,
        totalNodes,
      },
    });
    return;
  }

  if (eventType === 'node_completed' || eventType === 'node_failed' || eventType === 'node_waiting') {
    const existing = [...ctx.messages].reverse().find(
      m => m.workflowNode?.nodeId === nodeId && m.workflowNode?.status === 'running',
    );
    if (existing?.workflowNode) {
      existing.workflowNode.status = eventType === 'node_completed'
        ? 'completed'
        : eventType === 'node_failed' ? 'failed' : 'waiting';
      if (data.output !== undefined) {
        existing.workflowNode.output = typeof data.output === 'string'
          ? data.output
          : JSON.stringify(data.output);
      }
      if (data.error) existing.workflowNode.error = String(data.error);
      if (totalNodes > 0) existing.workflowNode.totalNodes = totalNodes;
      if (nodeIndex > 0) existing.workflowNode.nodeIndex = nodeIndex;
    }
    return;
  }

  if (eventType === 'workflow_completed' || eventType === 'workflow_failed') {
    const startCard = [...ctx.messages].reverse().find(
      m => m.workflowNode?.nodeLabel === 'Workflow Started' && m.workflowNode?.status === 'running',
    );
    if (startCard?.workflowNode) {
      startCard.workflowNode.status = eventType === 'workflow_completed' ? 'completed' : 'failed';
      if (data.error) startCard.workflowNode.error = String(data.error);
    }
  }

  if (eventType === 'node_thinking') {
    const thinkingContent = typeof data.content === 'string' ? data.content : '';
    if (!thinkingContent || !nodeId) return;

    // Streaming tokens arrive as accumulated content (not deltas).
    // Replace the last line instead of pushing a duplicate.
    const isStreaming = data.kind === 'streaming';

    const existing = [...ctx.messages].reverse().find(
      m => m.subAgentActivity?.nodeId === nodeId && m.subAgentActivity?.status === 'running',
    );
    if (existing?.subAgentActivity) {
      if (isStreaming && existing.subAgentActivity.thinkingLines.length > 0) {
        // Replace last line — streaming sends the full accumulated text each time
        existing.subAgentActivity.thinkingLines[existing.subAgentActivity.thinkingLines.length - 1] = thinkingContent;
      } else {
        existing.subAgentActivity.thinkingLines.push(thinkingContent);
      }
      existing.subAgentActivity.latestThinking = thinkingContent;
    } else {
      ctx.messages.push({
        id:               `${ Date.now() }_sub_agent_${ nodeId }`,
        channelId:        agentId,
        threadId:         msgThreadId,
        role:             'assistant',
        kind:             'sub_agent_activity',
        content:          '',
        subAgentActivity: {
          nodeId,
          nodeLabel:      nodeLabel || nodeId,
          status:         'running',
          thinkingLines:  [thinkingContent],
          latestThinking: thinkingContent,
        },
      });
    }
    return;
  }

  if (eventType === 'sub_agent_blocked') {
    const existing = [...ctx.messages].reverse().find(
      m => m.subAgentActivity?.nodeId === nodeId && m.subAgentActivity?.status === 'running',
    );
    if (existing?.subAgentActivity) {
      existing.subAgentActivity.status = 'blocked';
      const question = typeof data.question === 'string' ? data.question : '';
      if (question) {
        existing.subAgentActivity.thinkingLines.push(`[Asking orchestrator] ${ question }`);
        existing.subAgentActivity.latestThinking = 'Waiting for orchestrator...';
      }
    }
    return;
  }

  if (eventType === 'sub_agent_completed' || eventType === 'sub_agent_failed') {
    const existing = [...ctx.messages].reverse().find(
      m => m.subAgentActivity?.nodeId === nodeId &&
           (m.subAgentActivity?.status === 'running' || m.subAgentActivity?.status === 'blocked'),
    );
    if (existing?.subAgentActivity) {
      existing.subAgentActivity.status = eventType === 'sub_agent_completed' ? 'completed' : 'failed';
      if (data.output !== undefined) {
        existing.subAgentActivity.output = typeof data.output === 'string'
          ? data.output
          : JSON.stringify(data.output);
      }
      if (data.error) existing.subAgentActivity.error = String(data.error);
    }
  }

  // edge_activated and other sub-events are visual-only (canvas), skip chat
}

// ─── Protocol no-ops ────────────────────────────────────────────

function handleNoop(): void { /* protocol-level — nothing to do */ }

// ─── Helper (moved from AgentPersonaModel module scope) ─────────

const TOOL_VERB_MAP: Record<string, string> = {
  // Execution
  exec:                        'Running',
  exec_command:                'Running',
  shell:                       'Running',
  bash:                        'Running',
  run_command:                 'Running',
  exechost:                    'Running on host',
  // Search
  file_search:                 'Searching',
  // Git / GitHub
  git_status:                  'Checking status',
  git_log:                     'Reviewing history',
  git_diff:                    'Comparing changes',
  git_add:                     'Staging',
  git_commit:                  'Committing',
  git_push:                    'Pushing',
  git_pull:                    'Pulling',
  git_branch:                  'Branching',
  git_checkout:                'Switching branch',
  git_stash:                   'Stashing',
  git_blame:                   'Blaming',
  git_conflicts:               'Resolving conflicts',
  github_create_pr:            'Creating PR',
  github_create_issue:         'Creating issue',
  github_get_issue:            'Fetching issue',
  github_get_issues:           'Fetching issues',
  github_read_file:            'Reading',
  github_create_file:          'Creating',
  github_update_file:          'Updating',
  github_comment_on_issue:     'Commenting',
  // Docker
  docker_build:                'Building image',
  docker_run:                  'Running container',
  docker_exec:                 'Executing',
  docker_ps:                   'Listing containers',
  docker_logs:                 'Reading logs',
  docker_pull:                 'Pulling image',
  docker_stop:                 'Stopping container',
  docker_rm:                   'Removing container',
  docker_images:               'Listing images',
  // Database
  pg_query:                    'Querying',
  pg_queryall:                 'Querying',
  pg_queryone:                 'Querying',
  pg_execute:                  'Executing SQL',
  pg_count:                    'Counting',
  pg_transaction:              'Running transaction',
  // Redis
  redis_get:                   'Reading cache',
  redis_set:                   'Writing cache',
  redis_del:                   'Clearing cache',
  // Workflows
  execute_workflow:            'Running workflow',
  validate_workflow:           'Validating workflow',
  patch_workflow:              'Patching workflow',
  diagnose_webhook:            'Diagnosing webhook',
  // Playwright / Browser
  click_element:               'Clicking',
  get_page_snapshot:           'Capturing page',
  get_page_text:               'Reading page',
  set_field:                   'Filling form',
  scroll_to_element:           'Scrolling',
  // Slack
  slack_send_message:          'Messaging',
  slack_search_users:          'Searching users',
  // Calendar
  calendar_list:               'Checking calendar',
  calendar_create:             'Creating event',
  calendar_list_upcoming:      'Checking schedule',
  // Skills / Projects
  create_skill:                'Creating skill',
  // Channel
  send_notification_to_human:  'Notifying',
};

function toolNameToVerb(toolName: string): string {
  if (TOOL_VERB_MAP[toolName]) return TOOL_VERB_MAP[toolName];

  // Prefix-based fallbacks
  if (toolName.startsWith('fs_')) return 'Working with files';
  if (toolName.startsWith('git')) return 'Using git';
  if (toolName.startsWith('docker_')) return 'Using Docker';
  if (toolName.startsWith('kubectl_')) return 'Using kubectl';
  if (toolName.startsWith('pg_')) return 'Querying database';
  if (toolName.startsWith('redis_')) return 'Using cache';
  if (toolName.startsWith('slack_')) return 'Using Slack';
  if (toolName.includes('workflow')) return 'Working on workflow';

  return 'Working';
}

// ─── Factory ────────────────────────────────────────────────────

/**
 * Creates a MessageDispatcher with all standard handlers registered.
 */
export function createMessageDispatcher(): MessageDispatcher {
  const dispatcher = new MessageDispatcher();

  // Chat messages (4 aliases for primary, 1 for subconscious)
  // All flow through handleChatMessage for shared bubble-rendering logic.
  // The handler gates run-state updates on msg.type so subconscious
  // emissions don't flip graphRunning.
  dispatcher.register('chat_message', handleChatMessage);
  dispatcher.register('assistant_message', handleChatMessage);
  dispatcher.register('user_message', handleChatMessage);
  dispatcher.register('system_message', handleChatMessage);
  dispatcher.register('subconscious_message', handleChatMessage);

  // Speak
  dispatcher.register('speak_dispatch', handleSpeakDispatch);

  // Assets
  // register_or_activate_asset / deactivate_asset handlers removed —
  // see TabRegistry.

  // Progress / tools
  dispatcher.register('progress', handleProgress);
  dispatcher.register('plan_update', handleProgress);

  // Media
  dispatcher.register('chat_image', handleChatImage);

  // State
  dispatcher.register('transfer_data', handleTransferData);
  dispatcher.register('thread_created', handleThreadCreated);
  dispatcher.register('thread_restored', handleThreadRestored);
  dispatcher.register('token_info', handleTokenInfo);

  // Workflow
  dispatcher.register('workflow_execution_event', handleWorkflowExecutionEvent);

  // Inject (frontend→backend only; no-op if echoed back since UI is already updated optimistically)
  dispatcher.register('inject_message', handleNoop);

  // Protocol no-ops
  dispatcher.register('ack', handleNoop);
  dispatcher.register('ping', handleNoop);
  dispatcher.register('pong', handleNoop);
  dispatcher.register('subscribe', handleNoop);
  dispatcher.register('stop_run', handleNoop);

  return dispatcher;
}
