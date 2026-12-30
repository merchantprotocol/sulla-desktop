// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
import { AgentReadinessStatus, MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';
import { readAgentResultCard } from '@pkg/shared/agentResults/AgentResultCard';
import type { A2aInboundEnvelope, RemoteA2aStopMetadata } from '@pkg/shared/conversationServerA2a';
import { CloudSyncMessageId } from '@pkg/shared/CloudSyncMessageId';
import type { ProducerIdentity, ReplyAttemptSupersededEventPayload } from '@pkg/agent/types/ProducerIdentity';

import type { ChatMessage, AgentPersonaRegistry, RemoteA2aMessageMetadata } from '../registry/AgentPersonaRegistry';
import type { Ref } from 'vue';

const MAX_THINKING_CHARS = 10_000;
const RECENT_CHAT_EVENT_LIMIT = 4_096;

/** All views derive the same persisted row key from the producer's event envelope. */
function chatEventMessageId(_ctx: DispatchContext, agentId: string, threadId: string, msg: WebSocketMessage, kind = msg.type): string {
  let eventId = msg.id;
  if (!eventId) {
    const identity = JSON.stringify([
      msg.type,
      Number.isFinite(msg.timestamp) ? msg.timestamp : null,
      msg.data,
    ]) ?? '';
    let hash = 0x811c9dc5;
    let secondaryHash = 0x9e3779b9;
    for (let index = 0; index < identity.length; index++) {
      const code = identity.charCodeAt(index);
      hash ^= code;
      hash = Math.imul(hash, 0x01000193);
      secondaryHash = Math.imul(secondaryHash ^ code, 0x85ebca6b);
    }
    eventId = `missing_${ (hash >>> 0).toString(36) }_${ (secondaryHash >>> 0).toString(36) }`;
  }
  return CloudSyncMessageId.wsEventId(kind, [agentId, threadId, eventId]);
}

function appendThinkingMessage(
  ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage, content: string, reportingActivity?: 'status' | 'tool', createdAt?: number,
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
  const resolvedCreatedAt = typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0
    ? createdAt
    : (typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) && msg.timestamp > 0 ? msg.timestamp : undefined);
  ctx.messages.push({
    id, channelId: agentId, threadId: msgThreadId, role: 'assistant', kind: 'thinking', content, reportingActivity,
    ...(sourceId ? { thinkingEventIds: [sourceId] } : {}),
    ...(resolvedCreatedAt !== undefined ? { createdAt: resolvedCreatedAt } : {}),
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

/** Producer metadata that must survive the backend transcript-to-renderer mapping. */
export interface ProducerAwareChatMessage extends ChatMessage {
  producer?: ProducerIdentity;
  superseded?: boolean;
  supersededBy?: ProducerIdentity;
  /** Internal bridge when a renderer has restored a row absent from the live backend transcript. */
  supersessionMarker?: boolean;
}

/**
 * Shared state and helpers that handlers need from AgentPersonaService.
 * Constructed once and passed to all handlers.
 */
export interface DispatchContext {
  messages:             ProducerAwareChatMessage[];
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

/** Validates and compares only structured producer identities; message text is never considered. */
class ProducerIdentityReconciler {
  read(value: unknown): ProducerIdentity | undefined {
    const record = this.asRecord(value);
    if (!record || record.producerKind !== 'assistant_reply' ||
      typeof record.runId !== 'string' || !record.runId || typeof record.replyId !== 'string' || !record.replyId ||
      !Number.isInteger(record.attempt) || (record.attempt as number) < 1 ||
      typeof record.streamId !== 'string' || !record.streamId ||
      !Number.isInteger(record.segment) || (record.segment as number) < 0) return undefined;
    return {
      producerKind: 'assistant_reply',
      runId: record.runId,
      replyId: record.replyId,
      attempt: record.attempt as number,
      streamId: record.streamId,
      segment: record.segment as number,
    };
  }

  readSupersededEvent(messageType: string, value: unknown): ReplyAttemptSupersededEventPayload | undefined {
    const record = this.asRecord(value);
    if (!record || (messageType !== 'reply_attempt_superseded' && record.type !== 'reply_attempt_superseded' &&
      record.kind !== 'reply_attempt_superseded')) return undefined;
    const producerId = this.read(record.producerId);
    const supersededBy = this.read(record.supersededBy);
    if (!producerId || !supersededBy || typeof record.replyId !== 'string' || record.replyId !== producerId.replyId ||
      record.replyId !== supersededBy.replyId || supersededBy.attempt <= producerId.attempt) return undefined;
    return { replyId: record.replyId, producerId, supersededBy };
  }

  sameAttempt(left: ProducerIdentity | undefined, right: ProducerIdentity): boolean {
    return !!left && left.producerKind === right.producerKind && left.runId === right.runId && left.replyId === right.replyId &&
      left.attempt === right.attempt && left.streamId === right.streamId;
  }

  sameIdentity(left: ProducerIdentity | undefined, right: ProducerIdentity): boolean {
    return this.sameAttempt(left, right) && left?.segment === right.segment;
  }

  sameReplySegment(left: ProducerIdentity | undefined, right: ProducerIdentity): boolean {
    return !!left && left.replyId === right.replyId && left.segment === right.segment;
  }

  supersededAttempt(
    messages: readonly ProducerAwareChatMessage[],
    producer: ProducerIdentity,
    agentId: string,
    threadId: string,
  ): ProducerAwareChatMessage | undefined {
    return messages.find(message => message.channelId === agentId && message.threadId === threadId &&
      message.superseded === true && this.sameAttempt(message.producer, producer));
  }

  messageId(agentId: string, threadId: string, producer: ProducerIdentity): string {
    return CloudSyncMessageId.wsEventId('streaming', [
      'producer', agentId, threadId, producer.replyId, producer.runId, producer.attempt, producer.streamId, producer.segment,
    ]);
  }

  insertAtLogicalPosition(messages: ProducerAwareChatMessage[], message: ProducerAwareChatMessage): void {
    const producer = message.producer;
    if (!producer) {
      messages.push(message);
      return;
    }
    const lastRetiredIndex = messages.findLastIndex(candidate => candidate.channelId === message.channelId &&
      candidate.threadId === message.threadId && candidate.superseded === true &&
      this.sameReplySegment(candidate.producer, producer));
    messages.splice(lastRetiredIndex < 0 ? messages.length : lastRetiredIndex + 1, 0, message);
  }

  clearSupersededAttempt<T extends ProducerAwareChatMessage & { _completed?: boolean }>(
    message: T,
    replacement: ProducerIdentity,
  ): T {
    const updated = { ...message } as T;
    if (!this.sameIdentity(message.producer, replacement)) {
      delete updated.superseded;
      delete updated.supersededBy;
      delete updated.replyDisposition;
      delete updated.replyAttribution;
      delete updated.agentReporting;
      delete updated.decisionFollowUpId;
      delete updated.fileReferences;
      delete updated.inlineFileReference;
      delete updated.terminalRunError;
      delete updated._completed;
    }
    return updated;
  }

  applySupersession(
    messages: ProducerAwareChatMessage[],
    agentId: string,
    threadId: string,
    event: ReplyAttemptSupersededEventPayload,
  ): number {
    let updated = 0;
    for (const message of messages) {
      if (message.channelId !== agentId || message.threadId !== threadId || !this.sameAttempt(message.producer, event.producerId)) continue;
      message.superseded = true;
      message.supersededBy = event.supersededBy;
      (message as ProducerAwareChatMessage & { _completed?: boolean })._completed = true;
      updated++;
    }
    return updated;
  }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  }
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
    if (!envelope || !sender || (envelope.origin !== undefined && !this.isOrigin(envelope.origin))) return false;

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

  private isOrigin(value: unknown): boolean {
    const origin = this.asRecord(value);
    return !!origin && ['slack', 'discord', 'teams', 'email'].includes(String(origin.channel)) &&
      ['directive', 'information_only'].includes(String(origin.trustLevel)) &&
      ['workspaceId', 'conversationId', 'threadKey', 'eventId', 'senderId'].every(field =>
        typeof origin[field] === 'string' && (origin[field] as string).trim().length > 0 && (origin[field] as string).length <= 256);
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

/** Resolves canonical event timestamps across payload fields before falling back to live receipt time. */
class MessageTimestampResolver {
  constructor(private readonly now: () => number = Date.now) {}

  valid(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  }

  resolve(
    msg: WebSocketMessage,
    data: Record<string, unknown> | null,
    inlineFileReference?: Record<string, unknown>,
  ): number {
    return this.valid(inlineFileReference?.createdAt)
      ?? this.valid(data?.createdAt)
      ?? this.valid(data?.timestamp)
      ?? this.valid(msg.timestamp)
      ?? this.now();
  }

  resolveRemoteA2a(msg: WebSocketMessage, metadata: RemoteA2aMessageMetadata): number {
    const parsed = metadata.remoteA2a?.receivedAt ? Date.parse(metadata.remoteA2a.receivedAt) : NaN;
    const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
      ? msg.data as Record<string, unknown>
      : null;
    return this.valid(parsed) ?? this.resolve(msg, data);
  }

  resolveRestored(row: Record<string, unknown>): number | undefined {
    return this.valid(row.timestamp) ?? this.valid(row.createdAt);
  }
}

// ─── Dispatcher ─────────────────────────────────────────────────

export class MessageDispatcher {
  private readonly handlers = new Map<string, MessageHandler>();
  private readonly recentChatEvents = new Set<string>();
  private restoredChatEvents = false;

  constructor(
    private readonly remoteA2aMetadataReader = new RemoteA2aMetadataReader(),
    private readonly timestampResolver = new MessageTimestampResolver(),
  ) {}

  register(type: string, handler: MessageHandler): void {
    this.handlers.set(type, handler);
  }

  dispatch(ctx: DispatchContext, agentId: string, threadId: string, msg: WebSocketMessage): void {
    const remoteA2a = this.remoteA2aMetadataReader.read(msg.type, msg.data);
    if (remoteA2a.kind === 'invalid') {
      console.warn('[MessageDispatcher] Invalid remote A2A message metadata dropped');
      return;
    }
    if (remoteA2a.kind === 'valid') {
      this.appendRemoteA2aMessage(ctx, agentId, remoteA2a.threadId, remoteA2a.metadata, msg);
      return;
    }

    const handler = this.handlers.get(msg.type);
    if (handler) {
      if (handler === handleChatMessage && msg.id && this.isRepeatedChatEvent(ctx, agentId, threadId, msg)) return;
      handler(ctx, agentId, threadId, msg);
      const data = msg.data as any;
      if (data?.modelStatus && typeof data.modelStatus.model === 'string' && !data.readinessWaitId) {
        for (let index = ctx.messages.length - 1; index >= 0; index--) {
          const message = ctx.messages[index];
          if (message.channelId === agentId && message.threadId === threadId) { message.modelStatus = data.modelStatus; break }
        }
      }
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
    msg: WebSocketMessage,
  ): void {
    const cloudMessageId = metadata.remoteA2a?.cloudMessageId ?? metadata.remoteA2aStop?.cloudMessageId;
    if (!cloudMessageId) return;

    const id = `remote_a2a_${encodeURIComponent(cloudMessageId)}`;
    if (ctx.messages.some(message => message.id === id)) return;
    ctx.messages.push({
      id,
      createdAt: this.timestampResolver.resolveRemoteA2a(msg, metadata),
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

// Return the last bubble's content, or undefined if the final needs its own bubble.
function reconcileStreamSegments(segments: string[], final: string, oneStream: boolean): string | undefined {
  const last = segments[segments.length - 1];
  if (segments.length === 1) {
    // Main's exact-prefix rule counts Markdown padding. Only trim the edges
    // for this extension check; the replacement is always the verbatim final.
    const prefix = last.trim();
    const incoming = final.trim();
    if (incoming === prefix) return final; // same reply, only edge blank lines differ
    if (incoming.length > prefix.length && prefix.length >= incoming.length * 0.6 && incoming.startsWith(prefix)) return final;
  }
  let rest = final;
  for (const [index, segment] of segments.entries()) {
    if (index > 0 && !rest.startsWith(segment) && !segment.startsWith(rest)) {
      // Only a known segment boundary can supply a missing separator. After
      // a line break leave the next line's indentation on the content itself.
      rest = rest.replace(/^(?:[ \t]*\r?\n)+|^[ \t]+/, '');
    }
    if (segment.startsWith(rest)) return last; // the complete final is already visible
    if (index === segments.length - 1 && oneStream) {
      const unseen = rest.slice(segment.length);
      const visibleLength = (text: string) => text.replace(/\s/g, '').length;
      if (rest.startsWith(segment) && visibleLength(unseen) <= visibleLength(final) * 0.4) return rest;

      // A single prose bubble can also gain a tail while its spacing is
      // corrected. Use word boundaries to recognize an extension ONLY for
      // replacement: never use this comparison to discard authoritative text.
      if (segments.length === 1 && !rest.startsWith(segment)) {
        const words = segment.split(/ +/);
        const finalWords = rest.split(/ +/);
        if (words.length < finalWords.length && words.every((word, i) => word === finalWords[i]) &&
            visibleLength(segment) >= visibleLength(final) * 0.6) return final;
      }
    }
    if (!rest.startsWith(segment)) break;
    rest = rest.slice(segment.length);
  }
  return undefined;
}

function handleChatMessage(ctx: DispatchContext, agentId: string, msgThreadId: string, msg: WebSocketMessage): void {
  const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? msg.data as Record<string, any> : null;
  const timestampResolver = new MessageTimestampResolver();
  const resolvedTimestamp = timestampResolver.resolve(msg, data);
  const creationTime = { createdAt: resolvedTimestamp };
  const producerIdentity = new ProducerIdentityReconciler();
  const supersededEvent = producerIdentity.readSupersededEvent(msg.type, data);
  if (supersededEvent) {
    const updated = producerIdentity.applySupersession(ctx.messages, agentId, msgThreadId, supersededEvent);
    if (updated === 0) {
      const identity = supersededEvent.producerId;
      const marker: ProducerAwareChatMessage & { _completed?: boolean } = {
        id: producerIdentity.messageId(agentId, msgThreadId, identity),
        ...creationTime,
        channelId: agentId,
        threadId: msgThreadId,
        role: 'assistant',
        kind: 'streaming',
        content: '',
        producer: identity,
        superseded: true,
        supersededBy: supersededEvent.supersededBy,
        supersessionMarker: true,
        _completed: true,
      };
      producerIdentity.insertAtLogicalPosition(ctx.messages, marker);
    }
    return;
  }
  if (data && MemoryWaitNoticeStatus.apply(ctx.messages, agentId, msgThreadId, data, resolvedTimestamp)) return;
  if (data && AgentReadinessStatus.apply(ctx.messages, agentId, msgThreadId, data, resolvedTimestamp)) return;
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
    const inlineCreatedAt = timestampResolver.resolve(
      msg,
      data,
      inline && typeof inline === 'object' ? inline as Record<string, unknown> : undefined,
    );
    ctx.messages.push({
      id, createdAt: inlineCreatedAt, channelId: agentId, threadId: msgThreadId, role: 'assistant', content: '',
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
    // Keep a frame-derived identity scoped to the originating chat; never
    // collapse distinct events by their display text.
    const id = chatEventMessageId(ctx, agentId, msgThreadId, msg, 'chat_tool_activity');
    if (ctx.messages.some(message => message.id === id)) return;
    const record: ChatMessage & { _completed: boolean } = {
      id,
      ...creationTime,
      channelId: agentId, threadId: msgThreadId, role: 'assistant', kind: 'thinking', content: '',
      chatToolActivity: activity.chatToolActivity,
      _completed: true,
    };
    ctx.messages.push(record);
    return;
  }
  if (activity?.kind === 'status_report') {
    const clearStatusReport = data?.clearStatusReport === true;
    const text = contentToString(data?.content ?? '').trim();
    if (!clearStatusReport && !text) return;
    const id = chatEventMessageId(ctx, agentId, msgThreadId, msg, 'status_report');
    if (ctx.messages.some(message => message.id === id)) return;
    ctx.messages.push({
      id,
      ...creationTime,
      channelId: agentId,
      threadId:  msgThreadId,
      role:      'assistant',
      kind:      'status_report',
      content:   clearStatusReport ? '' : text,
      ...(clearStatusReport ? { clearStatusReport: true } : {}),
    });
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
  const producer = producerIdentity.read(data.producer);
  const replyStreamId = producer?.streamId ?? (msg.type === 'assistant_message' && typeof data.replyStreamId === 'string'
    ? data.replyStreamId : undefined);
  const replySegment = producer?.segment ?? (replyStreamId && Number.isInteger(data.replySegment) ? data.replySegment as number : undefined);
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
        message.threadId === msgThreadId && (producer
          ? producerIdentity.sameAttempt(message.producer, producer)
          : message.replyStreamId === replyStreamId));
      // Final turn intent may arrive after the provider already closed this
      // segment; apply it by ID to the completed bubble as well as the live one.
      const targetSegment = replySegment;
      const lastReply = replyMessages.at(-1);
      const closing = (agentReporting || replyDisposition) ? (targetSegment === undefined
        ? (replyDisposition === 'final' && lastReply?.replyDisposition === 'interim' ? undefined : lastReply)
        : replyMessages.findLast(message => message.replySegment === targetSegment) ??
          (replyDisposition === 'final' ? undefined : lastReply)) : undefined;
      if (closing && agentReporting) closing.agentReporting = agentReporting;
      if (closing && replyDisposition) closing.replyDisposition = replyDisposition;
      for (const message of ctx.messages) {
        if (message.kind !== 'streaming' || message.channelId !== agentId || message.threadId !== msgThreadId ||
          (producer ? !producerIdentity.sameAttempt(message.producer, producer) : message.replyStreamId !== replyStreamId)) continue;
        (message as ChatMessage & { _completed?: boolean })._completed = true;
        if (reportedModel) message.replyAttribution = { ...message.replyAttribution, model: reportedModel };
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
    const id = `decision-approval-${ approvalId }`;
    if (ctx.messages.some(message => message.id === id || (message.kind === 'tool_approval' && message.threadId === msgThreadId &&
      message.toolApproval?.approvalId === approvalId))) return;
    const title = typeof ta?.title === 'string' && ta.title.trim() ? ta.title.trim() : undefined;
    const expiresAt = typeof ta?.expiresAt === 'number' && Number.isFinite(ta.expiresAt) ? ta.expiresAt : undefined;

    ctx.messages.push({
      id,
      ...creationTime,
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
    const id = `decision-question-${ questionId }`;
    // A replayed decision card is the same card: one per decision id per thread.
    if (ctx.messages.some(message => message.id === id || (message.kind === 'tool_question' && message.threadId === msgThreadId &&
      message.toolQuestion?.questionId === questionId))) return;

    ctx.messages.push({
      id,
      ...creationTime,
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
      id:        chatEventMessageId(ctx, agentId, msgThreadId, msg, 'sub_agent_exchange'),
      ...creationTime,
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
      id:        chatEventMessageId(ctx, agentId, msgThreadId, msg, 'file_patch'),
      ...creationTime,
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
      id:        chatEventMessageId(ctx, agentId, msgThreadId, msg, 'workflow_document'),
      ...creationTime,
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
    const retiredAttempt = producer
      ? producerIdentity.supersededAttempt(ctx.messages, producer, agentId, msgThreadId) : undefined;
    if (producer && retiredAttempt) {
      const retiredIndex = ctx.messages.findLastIndex(message => message.channelId === agentId && message.threadId === msgThreadId &&
        producerIdentity.sameIdentity(message.producer, producer));
      const existingRetired = retiredIndex >= 0 ? ctx.messages[retiredIndex] : undefined;
      const retiredCreationTime = timestampResolver.valid(existingRetired?.createdAt) !== undefined
        ? { createdAt: existingRetired!.createdAt }
        : creationTime;
      const retiredMessage: ProducerAwareChatMessage & { _completed?: boolean } = {
        ...(existingRetired ?? {} as ProducerAwareChatMessage),
        id: existingRetired ? existingRetired.id : producerIdentity.messageId(agentId, msgThreadId, producer),
        ...retiredCreationTime,
        channelId: agentId,
        threadId: msgThreadId,
        role: 'assistant',
        kind: 'streaming',
        content: finalContent,
        producer,
        superseded: true,
        supersededBy: retiredAttempt.supersededBy,
        ...(replyStreamId ? { replyStreamId } : {}),
        ...(replySegment !== undefined ? { replySegment } : {}),
        ...(agentReporting ? { agentReporting } : {}),
        ...(replyAttribution ? { replyAttribution } : {}),
        ...referenceUpdate,
        _completed: true,
      };
      if (retiredIndex >= 0) ctx.messages[retiredIndex] = retiredMessage;
      else producerIdentity.insertAtLogicalPosition(ctx.messages, retiredMessage);
      return;
    }
    // Streaming chunks carry the FULL accumulated text-so-far, not deltas.
    // First preference: the producer's stable logical segment. A later attempt
    // with the same replyId + segment replaces that row in place; legacy events
    // continue to use replyStreamId + replySegment. A provider
    // tool card is sent a microtask after the text around it and can land
    // between two chunks of one segment; arrival order must never copy the
    // reply into a second bubble. (An unnumbered id may span several bubbles
    // split by boundaries, so it keeps the open-bubble rule below.)
    let existingIdx = producer
      ? ctx.messages.findLastIndex(m => m.role === 'assistant' && m.channelId === agentId &&
        m.threadId === msgThreadId && m.superseded !== true && producerIdentity.sameReplySegment(m.producer, producer))
      : replySegment === undefined ? -1 : ctx.messages.findLastIndex(m =>
        m.kind === 'streaming' && m.role === 'assistant' && m.channelId === agentId && m.threadId === msgThreadId &&
        m.replyStreamId === replyStreamId && m.replySegment === replySegment);
    // Next: an open streaming bubble of this reply — replace its content.
    for (let i = ctx.messages.length - 1; !producer && existingIdx === -1 && i >= 0; i--) {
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
      const existingProducer = (ctx.messages[existingIdx] as ProducerAwareChatMessage).producer;
      const resumedOpenBubble = !(ctx.messages[existingIdx] as any)._completed ||
        (!!producer && !producerIdentity.sameIdentity(existingProducer, producer));
      if (producer) {
        const existing = ctx.messages[existingIdx] as ProducerAwareChatMessage & { _completed?: boolean };
        const updated = producerIdentity.clearSupersededAttempt(existing, producer);
        ctx.messages[existingIdx] = {
          ...updated,
          kind: 'streaming',
          content: finalContent,
          producer,
          ...(replyStreamId ? { replyStreamId } : {}),
          ...(replySegment !== undefined ? { replySegment } : {}),
          ...(agentReporting ? { agentReporting } : {}),
          ...(replyAttribution ? { replyAttribution } : {}),
          ...referenceUpdate,
        };
      } else {
        ctx.messages[existingIdx] = { ...ctx.messages[existingIdx], content: finalContent, ...referenceUpdate };
      }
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
    // their stable attempt/segment ID from producer identity, not the first packet.
    const id = producer
      ? producerIdentity.messageId(agentId, msgThreadId, producer)
      : replySegment === undefined
        ? chatEventMessageId(ctx, agentId, msgThreadId, msg, 'streaming')
        : CloudSyncMessageId.wsEventId('streaming', ['segment', agentId, msgThreadId, replyStreamId, replySegment]);
    const message: ProducerAwareChatMessage = {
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
      ...(replySegment !== undefined ? { replySegment } : {}),
      ...(producer ? { producer } : {}),
      ...referenceUpdate,
    };
    producer ? producerIdentity.insertAtLogicalPosition(ctx.messages, message) : ctx.messages.push(message);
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
        ? data.reportingActivity : undefined,
      resolvedTimestamp);
    return;
  }

  const producerFinal = !!producer && role === 'assistant' &&
    (kind === undefined || kind === 'text' || data.standaloneReply === true) && !terminalRunError;

  // Producer-bearing final events reconcile by stable logical segment identity. They never
  // use content similarity to attach one logical reply to another reply's stream.
  if (producerFinal && producer) {
    const retiredAttempt = producerIdentity.supersededAttempt(ctx.messages, producer, agentId, msgThreadId);
    if (retiredAttempt) {
      const retiredIndex = ctx.messages.findLastIndex(message => message.channelId === agentId && message.threadId === msgThreadId &&
        producerIdentity.sameIdentity(message.producer, producer));
      const existingRetired = retiredIndex >= 0 ? ctx.messages[retiredIndex] : undefined;
      const retiredCreationTime = timestampResolver.valid(existingRetired?.createdAt) !== undefined
        ? { createdAt: existingRetired!.createdAt }
        : creationTime;
      const retiredMessage: ProducerAwareChatMessage & { _completed?: boolean } = {
        ...(existingRetired ?? {} as ProducerAwareChatMessage),
        id: existingRetired ? existingRetired.id : producerIdentity.messageId(agentId, msgThreadId, producer),
        ...retiredCreationTime,
        channelId: agentId,
        threadId: msgThreadId,
        role: 'assistant',
        kind: (kind ?? 'text') as ChatMessage['kind'],
        content: finalContent,
        producer,
        superseded: true,
        supersededBy: retiredAttempt.supersededBy,
        ...(replyStreamId ? { replyStreamId } : {}),
        ...(replySegment !== undefined ? { replySegment } : {}),
        ...(agentReporting ? { agentReporting } : {}),
        ...(decisionFollowUpId ? { decisionFollowUpId } : {}),
        ...(replyAttribution ? { replyAttribution } : {}),
        ...referenceUpdate,
        _completed: true,
      };
      if (retiredIndex >= 0) ctx.messages[retiredIndex] = retiredMessage;
      else producerIdentity.insertAtLogicalPosition(ctx.messages, retiredMessage);
      return;
    }
    const logicalIndex = ctx.messages.findLastIndex(message => message.role === 'assistant' && message.channelId === agentId &&
      message.threadId === msgThreadId && message.superseded !== true && producerIdentity.sameReplySegment(message.producer, producer));
    if (logicalIndex >= 0) {
      const existing = ctx.messages[logicalIndex] as ProducerAwareChatMessage & { _completed?: boolean };
      const prepared = producerIdentity.clearSupersededAttempt(existing, producer);
      const replyDisposition = data.replyDisposition === 'interim' || data.replyDisposition === 'final'
        ? data.replyDisposition as 'interim' | 'final' : undefined;
      const updated = {
        ...prepared,
        kind: kind ?? 'text',
        content: finalContent,
        producer,
        ...(replyStreamId ? { replyStreamId } : {}),
        ...(replySegment !== undefined ? { replySegment } : {}),
        ...(agentReporting ? { agentReporting } : {}),
        ...(decisionFollowUpId ? { decisionFollowUpId } : {}),
        ...(replyAttribution ? { replyAttribution } : {}),
        ...(replyDisposition ? { replyDisposition } : {}),
        ...referenceUpdate,
      } as ProducerAwareChatMessage & { _completed?: boolean };
      updated._completed = true;
      ctx.messages[logicalIndex] = updated;
      for (let i = ctx.messages.length - 1; i >= 0; i--) {
        const message = ctx.messages[i];
        if (message.kind === 'thinking' && message.role === 'assistant' && !(message as any)._completed) {
          (message as any)._completed = true;
          break;
        }
      }
      ctx.registry.setLoading(agentId, false);
      return;
    }
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const message = ctx.messages[i];
      if (message.kind === 'thinking' && message.role === 'assistant' && !(message as any)._completed) {
        (message as any)._completed = true;
        break;
      }
    }
  }

  // ── Non-streaming assistant message: reconcile legacy events with any streaming segments ──
  if (role === 'assistant' && !producer) {
    // Collect recent assistant streaming bubbles (our segmented view of this
    // turn). Walk back until we hit a user message or non-assistant kind.
    const recentStreamIndexes: number[] = [];
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if (replyBoundary(m) || m.role !== 'assistant') break;
      if (m.kind === 'streaming' && m.threadId === msgThreadId && belongsToReply(m)) recentStreamIndexes.push(i);
    }

    if (!terminalRunError && data?.standaloneReply !== true && recentStreamIndexes.length > 0) {
      // The user has already seen the streaming segments. NEVER wipe them
      // here — abort messages, error notices, and other status pings would
      // erase the actual response content (this is the bug where hitting
      // Stop blanked everything except thinking bubbles).
      //
      // Two cases:
      //   1. Incoming content is the post-stream "full reply" dump (matches
      //      the concatenated segments). Drop it — segments already cover it.
      //   2. Incoming content is something else (status, error, abort,
      //      separate follow-up). Let it through as a new bubble alongside
      //      the segments.
      const lastSegment = recentStreamIndexes[0];
      // The final reply carries no stream id. Its extra text can only go into
      // the last segment when every segment here provably belongs to one stream.
      const lastStreamId = ctx.messages[lastSegment].replyStreamId;
      const oneStream = recentStreamIndexes.length === 1 ||
        (lastStreamId !== undefined && recentStreamIndexes.every(i => ctx.messages[i].replyStreamId === lastStreamId));
      const segments = recentStreamIndexes.slice().reverse().map(i => ctx.messages[i].content);
      const tail = reconcileStreamSegments(segments, finalContent, oneStream);
      if (tail !== undefined) {
        if (tail !== ctx.messages[lastSegment].content) ctx.messages[lastSegment] = { ...ctx.messages[lastSegment], content: tail };
        if (explicitReferences?.length) ctx.messages[lastSegment] = { ...ctx.messages[lastSegment], ...referenceUpdate };
        // Close any open thinking bubble and swallow the duplicate dump.
        for (let i = ctx.messages.length - 1; i >= 0; i--) {
          const m = ctx.messages[i];
          if (m.kind === 'thinking' && m.role === 'assistant' && !(m as any)._completed) {
            (ctx.messages[i] as any)._completed = true;
            break;
          }
        }
        return;
      }
      // Different content — keep the segments, fall through and append the
      // incoming message as a new bubble below them.
    }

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

  // A retired attempt can still send a late status/error event. It is audit-only
  // and must never create a new visible row after its retry has started.
  if (producer && producerIdentity.supersededAttempt(ctx.messages, producer, agentId, msgThreadId)) {
    return;
  }

  const message: ChatMessage = {
    id:        producer
      ? producerIdentity.messageId(agentId, msgThreadId, producer)
      : chatEventMessageId(ctx, agentId, msgThreadId, msg),
    ...creationTime,
    channelId: agentId,
    threadId:  msgThreadId,
    role,
    kind:      kind as ChatMessage['kind'],
    content:   finalContent,
    ...(terminalRunError ? { terminalRunError } : {}),
    ...(agentReporting ? { agentReporting } : {}),
    ...(decisionFollowUpId ? { decisionFollowUpId } : {}),
    ...(replyAttribution ? { replyAttribution } : {}),
    ...(producer ? { producer } : {}),
    ...(producer ? { replyStreamId, replySegment } : {}),
    ...(producer && (data.replyDisposition === 'interim' || data.replyDisposition === 'final')
      ? { replyDisposition: data.replyDisposition as 'interim' | 'final' } : {}),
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
  producer ? producerIdentity.insertAtLogicalPosition(ctx.messages, message as ProducerAwareChatMessage) : ctx.messages.push(message);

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
    id:        chatEventMessageId(ctx, agentId, msgThreadId, msg, 'speak'),
    createdAt: new MessageTimestampResolver().resolve(msg, data),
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
      const messageId = `tool_${ encodeURIComponent(toolRunId) }`;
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
        createdAt: new MessageTimestampResolver().resolve(msg, data),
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
    id:        chatEventMessageId(ctx, agentId, msgThreadId, msg, 'chat_image'),
    createdAt: new MessageTimestampResolver().resolve(msg, data),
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

    // Mark all open thinking and streaming bubbles as completed so the helix/timer/cursor stops
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      const m = ctx.messages[i];
      if ((m.kind === 'thinking' || m.kind === 'streaming') && m.role === 'assistant' && !(m as any)._completed) {
        if (m.kind === 'thinking') {
          console.log(`[ThinkingTrace] CLOSED thinking bubble id=${ m.id } reason=${ event } (channel=${ agentId }, bubbleThreadId=${ m.threadId })`);
        }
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
    const timestampResolver = new MessageTimestampResolver();
    for (const [index, m] of restoredMessages.entries()) {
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
      const restoredAt = timestampResolver.resolveRestored(m && typeof m === 'object' ? m as Record<string, unknown> : {});
      ctx.messages.push({
        id:        id || `restored_${ msg.id || (Number.isFinite(msg.timestamp) ? msg.timestamp : 0) }_${ index }`,
        ...(restoredAt !== undefined ? { createdAt: restoredAt } : {}),
        channelId: agentId,
        threadId:  msgThreadId,
        role,
        content,
        ...(remoteA2a.kind === 'valid' ? { metadata: remoteA2a.metadata } : {}),
        ...(typeof m.kind === 'string' && m.kind ? { kind: m.kind } : {}),
      });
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
  const eventCreatedAt = new MessageTimestampResolver().resolve(msg, data);

  if (eventType === 'workflow_started') {
    ctx.messages.push({
      id:           chatEventMessageId(ctx, agentId, msgThreadId, msg, 'workflow_started'),
      createdAt:    eventCreatedAt,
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
      id:           chatEventMessageId(ctx, agentId, msgThreadId, msg, `workflow_node_${ nodeId }`),
      createdAt:    eventCreatedAt,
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
        id:               chatEventMessageId(ctx, agentId, msgThreadId, msg, 'sub_agent_activity'),
        createdAt:        eventCreatedAt,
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
  dispatcher.register('reply_attempt_superseded', handleChatMessage);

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
