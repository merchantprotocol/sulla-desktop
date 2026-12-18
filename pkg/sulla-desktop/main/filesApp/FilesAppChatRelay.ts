// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomBytes } from 'node:crypto';

import type { ChatMessage } from '@pkg/agent/languagemodels/BaseLanguageModel';
import { getWebSocketClientService } from '@pkg/agent/services/WebSocketClientService';
import { stripProtocolTags } from '@pkg/agent/utils/stripProtocolTags';
import { acquireChatActivity, releaseChatActivity } from '@pkg/main/SleepPreventionService';

import { FilesAppRateLimiter } from './FilesAppRateLimiter';

import type { FilesAppSessionRecord } from './FilesAppSessionRegistry';
import {
  FILES_APP_MAX_CONTEXT_BYTES,
  type FilesAppChatEvent,
  type FilesAppChatHistoryResponse,
  type FilesAppChatMessage,
  type FilesAppChatSendRequest,
  type FilesAppChatSendResponse,
  type FilesAppChatStopResponse,
  type FilesAppErrorCode,
  type FilesAppResult,
} from '@pkg/shared/filesAppBridge';

export interface FilesAppChatWsMessage {
  type:  string;
  data?: unknown;
}

export interface FilesAppChatWsPort {
  connect(channel: string): void;
  send(channel: string, payload: Record<string, unknown>): void | Promise<unknown>;
  onMessage(channel: string, handler: (msg: FilesAppChatWsMessage) => void): (() => void) | null;
  isConnected?(channel: string): boolean;
}

export interface FilesAppAgentRecord {
  slug:     string;
  enabled?: boolean;
  status?:  string;
}

export interface FilesAppAgentLookupPort {
  findBySlug(slug: string): Promise<FilesAppAgentRecord | null | undefined>;
}

export interface FilesAppChatHistoryPort {
  loadThreadMessages(threadId: string, limit: number): Promise<FilesAppChatMessage[]>;
}

export interface FilesAppSleepHoldPort {
  acquire(id: string): void;
  release(id: string): void;
}

export interface FilesAppChatRelayDependencies {
  ws?:           FilesAppChatWsPort;
  agentLookup?:  FilesAppAgentLookupPort;
  historyStore?: FilesAppChatHistoryPort;
  rateLimiter?:  FilesAppRateLimiter;
  sleepHold?:    FilesAppSleepHoldPort;
  now?:          () => number;
}

export type FilesAppChatEventEmitter = (event: FilesAppChatEvent) => void;

export type FilesAppAgentAvailabilityResult =
  | { ok: true; agentId: string }
  | { ok: false; code: 'AGENT_UNAVAILABLE'; error: string };

interface ActiveTurnState {
  sessionId:      string;
  grantId:        string;
  threadKey:      string;
  threadId:       string;
  turnId:         string;
  emitEvent:      FilesAppChatEventEmitter;
  streamBuffer:   string;
  lastFinalText:  string;
  activeToolRuns: Map<string, string>;
}

const FILES_APP_CHAT_CHANNEL = 'sulla-desktop';
const FORBIDDEN_AGENT_ID = 'sulla-desktop';
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const THREAD_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const FILES_APP_CONTEXT_MARKER = '\n\n[Files App Context]\n';
const FILES_APP_CONTEXT_RE = /\r?\n\r?\n\[Files App Context\]\r?\n[\s\S]*$/;
const MAX_LIVE_MESSAGES_PER_THREAD = 100;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 200;
const MERGE_DEDUP_WINDOW_MS = 15_000;

class DefaultWsPort implements FilesAppChatWsPort {
  connect(channel: string): void {
    getWebSocketClientService().connect(channel);
  }

  send(channel: string, payload: Record<string, unknown>): void | Promise<unknown> {
    return getWebSocketClientService().send(channel, payload);
  }

  onMessage(channel: string, handler: (msg: FilesAppChatWsMessage) => void): (() => void) | null {
    return getWebSocketClientService().onMessage(channel, (msg) => {
      handler({ type: msg.type, data: msg.data });
    });
  }

  isConnected(channel: string): boolean {
    return getWebSocketClientService().isConnected(channel);
  }
}

class DefaultAgentLookupPort implements FilesAppAgentLookupPort {
  async findBySlug(slug: string): Promise<FilesAppAgentRecord | null | undefined> {
    const { agentDefinitionService } = await import('@pkg/agent/services/AgentDefinitionService');

    return agentDefinitionService.findBySlug(slug);
  }
}

class DefaultChatHistoryPort implements FilesAppChatHistoryPort {
  async loadThreadMessages(threadId: string, limit: number): Promise<FilesAppChatMessage[]> {
    const { loadThreadState } = await import('@pkg/agent/nodes/ThreadStateStore');
    const state = await loadThreadState(threadId);
    const rawMessages: ChatMessage[] = Array.isArray(state?.messages) ? state.messages : [];
    const normalized: FilesAppChatMessage[] = [];

    for (let i = 0; i < rawMessages.length; i++) {
      const msg = rawMessages[i];

      if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
        continue;
      }

      const rawText = this.extractText(msg.content);
      const withoutContext = msg.role === 'user'
        ? rawText.replace(FILES_APP_CONTEXT_RE, '')
        : rawText;
      const cleaned = stripProtocolTags(withoutContext).trim();

      if (!cleaned) {
        continue;
      }

      normalized.push({
        id:        typeof msg.id === 'string' && msg.id ? msg.id : `hist_${ i }`,
        role:      msg.role,
        content:   cleaned,
        createdAt: typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp) ? msg.timestamp : 0,
      });
    }

    return normalized.slice(-limit);
  }

  private extractText(content: ChatMessage['content']): string {
    if (typeof content === 'string') {
      return content;
    }

    if (!Array.isArray(content)) {
      return '';
    }

    return content
      .filter((block): block is { type: 'text'; text: string } => Boolean(block && block.type === 'text' && typeof (block as { text?: unknown }).text === 'string'))
      .map((block) => block.text)
      .join('\n');
  }
}

class DefaultSleepHoldPort implements FilesAppSleepHoldPort {
  acquire(id: string): void {
    acquireChatActivity(id);
  }

  release(id: string): void {
    releaseChatActivity(id);
  }
}

/**
 * Fail-closed live Agent Chat relay for Sulla Files Apps. Pins every turn to
 * an enabled non-default agent slug, scopes threadIds strictly in the main
 * process, isolates inbound WS frames, rejects interactive tool approvals,
 * and reads persisted history from ThreadStateStore merged with live turns.
 */
export class FilesAppChatRelay {
  private readonly ws: FilesAppChatWsPort;
  private readonly agentLookup: FilesAppAgentLookupPort;
  private readonly historyStore: FilesAppChatHistoryPort;
  private readonly rateLimiter: FilesAppRateLimiter;
  private readonly sleepHold: FilesAppSleepHoldPort;
  private readonly now: () => number;
  private readonly activeTurns = new Map<string, ActiveTurnState>();
  private readonly liveBuffers = new Map<string, FilesAppChatMessage[]>();
  private wsUnsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(deps: FilesAppChatRelayDependencies = {}) {
    this.ws = deps.ws ?? new DefaultWsPort();
    this.agentLookup = deps.agentLookup ?? new DefaultAgentLookupPort();
    this.historyStore = deps.historyStore ?? new DefaultChatHistoryPort();
    this.rateLimiter = deps.rateLimiter ?? new FilesAppRateLimiter();
    this.sleepHold = deps.sleepHold ?? new DefaultSleepHoldPort();
    this.now = deps.now ?? (() => Date.now());
  }

  async checkAgentAvailable(agentId: string | null | undefined): Promise<FilesAppAgentAvailabilityResult> {
    if (typeof agentId !== 'string') {
      return {
        ok:    false,
        code:  'AGENT_UNAVAILABLE',
        error: 'Files App chat requires a pinned agentId.',
      };
    }

    const trimmed = agentId.trim();

    if (!trimmed || trimmed === FORBIDDEN_AGENT_ID || !AGENT_ID_RE.test(trimmed)) {
      return {
        ok:    false,
        code:  'AGENT_UNAVAILABLE',
        error: `Agent "${ trimmed || '(empty)' }" is not permitted for Files App chat.`,
      };
    }

    try {
      const record = await this.agentLookup.findBySlug(trimmed);

      if (!record || record.enabled === false || record.status === 'archive') {
        return {
          ok:    false,
          code:  'AGENT_UNAVAILABLE',
          error: `Pinned agent "${ trimmed }" is unavailable or disabled.`,
        };
      }

      return { ok: true, agentId: trimmed };
    } catch {
      return {
        ok:    false,
        code:  'AGENT_UNAVAILABLE',
        error: `Unable to verify pinned agent "${ trimmed }".`,
      };
    }
  }

  buildScopedThreadId(grantId: string, threadKey: string): string {
    return `files-app:${ grantId }:${ threadKey }`;
  }

  async send(
    session: FilesAppSessionRecord,
    request: Pick<FilesAppChatSendRequest, 'threadKey' | 'text' | 'context'>,
    emitEvent: FilesAppChatEventEmitter,
    isSessionActive: () => boolean = () => true,
  ): Promise<FilesAppResult<FilesAppChatSendResponse>> {
    if (this.disposed || !isSessionActive()) {
      return this.fail('SESSION_EXPIRED', 'Files App chat relay is shut down.');
    }

    if (!session.manifest.chat.enabled) {
      return this.fail('FORBIDDEN', 'Chat access is disabled for this Files App.');
    }

    const keyError = this.validateThreadKey(session, request.threadKey);

    if (keyError) {
      return keyError;
    }

    if (typeof request.text !== 'string' || !request.text.trim()) {
      return this.fail('INVALID_REQUEST', 'Chat message text must be a non-empty string.');
    }

    const textBytes = Buffer.byteLength(request.text, 'utf8');

    if (textBytes > session.manifest.chat.maxMessageBytes) {
      return this.fail(
        'TOO_LARGE',
        `Chat message exceeds maxMessageBytes (${ session.manifest.chat.maxMessageBytes } bytes).`,
      );
    }

    let serializedContext = '';

    if (request.context !== undefined) {
      if (!request.context || typeof request.context !== 'object' || Array.isArray(request.context)) {
        return this.fail('INVALID_REQUEST', 'Chat context must be a plain JSON object.');
      }

      try {
        serializedContext = JSON.stringify(request.context);
      } catch {
        return this.fail('INVALID_REQUEST', 'Chat context must be JSON-serializable.');
      }

      if (Buffer.byteLength(serializedContext, 'utf8') > FILES_APP_MAX_CONTEXT_BYTES) {
        return this.fail(
          'TOO_LARGE',
          `Chat context exceeds maximum allowed size (${ FILES_APP_MAX_CONTEXT_BYTES } bytes).`,
        );
      }
    }

    const agentCheck = await this.checkAgentAvailable(session.manifest.chat.agentId);

    if (!agentCheck.ok) {
      return agentCheck;
    }

    if (this.disposed || !isSessionActive()) {
      return this.fail('SESSION_EXPIRED', 'Files App session is no longer active.');
    }

    const lock = this.rateLimiter.tryAcquireChatTurn(
      session.grantId,
      request.threadKey,
      session.manifest.chat.maxTurnsPerMinute,
    );

    if (!lock.ok) {
      return {
        ok:           false,
        code:         lock.code,
        error:        lock.error,
        ...(lock.retryAfterMs !== undefined ? { retryAfterMs: lock.retryAfterMs } : {}),
      };
    }

    const boundThreadId = this.buildScopedThreadId(session.grantId, request.threadKey);
    const composedContent = serializedContext
      ? `${ request.text }${ FILES_APP_CONTEXT_MARKER }${ serializedContext }`
      : request.text;
    const timestamp = this.now();

    this.ensureWsListener();
    this.sleepHold.acquire(this.sleepHoldKey(boundThreadId));

    const turnState: ActiveTurnState = {
      sessionId:      session.sessionId,
      grantId:        session.grantId,
      threadKey:      request.threadKey,
      threadId:       boundThreadId,
      turnId:         lock.turnId,
      emitEvent,
      streamBuffer:   '',
      lastFinalText:  '',
      activeToolRuns: new Map<string, string>(),
    };

    this.activeTurns.set(boundThreadId, turnState);
    this.pushLiveMessage(boundThreadId, {
      id:        this.nextMessageId('fuser'),
      role:      'user',
      content:   request.text,
      createdAt: timestamp,
    });

    try {
      await Promise.resolve(this.ws.send(FILES_APP_CHAT_CHANNEL, {
        type: 'user_message',
        data: {
          content:  composedContent,
          threadId: boundThreadId,
          metadata: {
            origin:      'files-app',
            source:      'files-app',
            inputSource: 'keyboard',
            threadId:    boundThreadId,
            agentId:     agentCheck.agentId,
          },
        },
        timestamp,
      }));
    } catch (error: unknown) {
      this.releaseTurn(boundThreadId, turnState);

      return this.fail(
        'INTERNAL_ERROR',
        error instanceof Error && error.message ? error.message : 'Failed to dispatch chat message.',
      );
    }

    return {
      ok:   true,
      data: {
        turnId:    lock.turnId,
        threadKey: request.threadKey,
        threadId:  boundThreadId,
      },
    };
  }

  stop(session: FilesAppSessionRecord, threadKey: string): FilesAppResult<FilesAppChatStopResponse> {
    if (!session.manifest.chat.enabled) {
      return this.fail('FORBIDDEN', 'Chat access is disabled for this Files App.');
    }

    const keyError = this.validateThreadKey(session, threadKey);

    if (keyError) {
      return keyError;
    }

    const threadId = this.buildScopedThreadId(session.grantId, threadKey);
    const active = this.activeTurns.get(threadId);

    this.sendStopRun(threadId);

    if (active) {
      this.releaseTurn(threadId, active);
      this.emitSafe(active, {
        sessionId: active.sessionId,
        threadKey: active.threadKey,
        kind:      'stopped',
        turnId:    active.turnId,
        timestamp: this.now(),
      });
    } else {
      this.rateLimiter.releaseChatTurn(session.grantId, threadKey);
      this.sleepHold.release(this.sleepHoldKey(threadId));
    }

    return { ok: true, data: { stopped: true } };
  }

  async history(
    session: FilesAppSessionRecord,
    threadKey: string,
    limit = DEFAULT_HISTORY_LIMIT,
  ): Promise<FilesAppResult<FilesAppChatHistoryResponse>> {
    if (!session.manifest.chat.enabled) {
      return this.fail('FORBIDDEN', 'Chat access is disabled for this Files App.');
    }

    const keyError = this.validateThreadKey(session, threadKey);

    if (keyError) {
      return keyError;
    }

    const effectiveLimit = Number.isFinite(limit)
      ? Math.min(Math.max(1, Math.floor(limit)), MAX_HISTORY_LIMIT)
      : DEFAULT_HISTORY_LIMIT;
    const threadId = this.buildScopedThreadId(session.grantId, threadKey);

    let persisted: FilesAppChatMessage[] = [];

    try {
      const loaded = await this.historyStore.loadThreadMessages(threadId, effectiveLimit);

      persisted = this.sanitizeMessages(loaded);
    } catch {
      persisted = [];
    }

    const live = this.sanitizeMessages(this.liveBuffers.get(threadId) ?? []);
    const merged = this.mergeMessages(persisted, live).slice(-effectiveLimit);

    return {
      ok:   true,
      data: {
        threadKey,
        threadId,
        messages: merged,
      },
    };
  }

  abortSessionTurns(sessionId: string): void {
    for (const [threadId, turn] of Array.from(this.activeTurns.entries())) {
      if (turn.sessionId !== sessionId) {
        continue;
      }

      this.sendStopRun(threadId);
      this.releaseTurn(threadId, turn);
    }
  }

  clearAllBuffers(): void {
    this.liveBuffers.clear();
  }

  clearGrantBuffers(grantId: string): void {
    const prefix = `files-app:${ grantId }:`;

    for (const threadId of Array.from(this.liveBuffers.keys())) {
      if (threadId.startsWith(prefix)) {
        this.liveBuffers.delete(threadId);
      }
    }
  }

  dispose(): void {
    this.disposed = true;

    for (const [threadId, turn] of Array.from(this.activeTurns.entries())) {
      this.sendStopRun(threadId);
      this.releaseTurn(threadId, turn);
    }

    this.activeTurns.clear();
    this.liveBuffers.clear();

    if (this.wsUnsubscribe) {
      try {
        this.wsUnsubscribe();
      } catch {
        // Ignore unsubscribe errors on shutdown.
      }

      this.wsUnsubscribe = null;
    }
  }

  private ensureWsListener(): void {
    if (this.wsUnsubscribe) {
      return;
    }

    this.ws.connect(FILES_APP_CHAT_CHANNEL);
    this.wsUnsubscribe = this.ws.onMessage(FILES_APP_CHAT_CHANNEL, (msg) => {
      this.handleInboundMessage(msg);
    });
  }

  private handleInboundMessage(msg: FilesAppChatWsMessage): void {
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.type === 'inline_file_reference' || msg.type === 'remote_a2a_card') {
      return;
    }

    const data = msg.data && typeof msg.data === 'object' ? (msg.data as Record<string, any>) : {};
    const threadId = typeof data.thread_id === 'string'
      ? data.thread_id
      : typeof data.threadId === 'string'
        ? data.threadId
        : '';

    if (!threadId || !threadId.startsWith('files-app:')) {
      return;
    }

    const turn = this.activeTurns.get(threadId);

    if (!turn) {
      return;
    }

    if (msg.type === 'progress') {
      this.handleProgressMessage(turn, data);

      return;
    }

    if (msg.type === 'transfer_data') {
      this.handleTransferData(threadId, turn, data);

      return;
    }

    if (msg.type !== 'assistant_message') {
      return;
    }

    this.handleAssistantMessage(threadId, turn, data);
  }

  private handleProgressMessage(turn: ActiveTurnState, data: Record<string, any>): void {
    if (data.phase === 'tool_call') {
      const toolRunId = typeof data.toolRunId === 'string' ? data.toolRunId : '';
      const toolName = typeof data.toolName === 'string' && data.toolName.trim() ? data.toolName.trim() : 'Tool';

      if (toolRunId) {
        turn.activeToolRuns.set(toolRunId, toolName);
      }

      this.emitSafe(turn, {
        sessionId: turn.sessionId,
        threadKey: turn.threadKey,
        kind:      'status',
        content:   `Running ${ toolName }…`,
        turnId:    turn.turnId,
        timestamp: this.now(),
      });

      return;
    }

    if (data.phase === 'tool_result') {
      const toolRunId = typeof data.toolRunId === 'string' ? data.toolRunId : '';
      const tracked = toolRunId ? turn.activeToolRuns.get(toolRunId) : undefined;
      const toolName = tracked || (typeof data.toolName === 'string' && data.toolName.trim() ? data.toolName.trim() : 'Tool');

      if (toolRunId) {
        turn.activeToolRuns.delete(toolRunId);
      }

      this.emitSafe(turn, {
        sessionId: turn.sessionId,
        threadKey: turn.threadKey,
        kind:      'status',
        content:   data.success === false ? `${ toolName } failed` : `${ toolName } completed`,
        turnId:    turn.turnId,
        timestamp: this.now(),
      });
    }
  }

  private handleTransferData(threadId: string, turn: ActiveTurnState, data: Record<string, any>): void {
    const content = typeof data.content === 'string' ? data.content : '';

    if (content !== 'graph_execution_complete' && content !== 'graph_execution_aborted') {
      return;
    }

    if (content === 'graph_execution_complete') {
      const trailing = turn.streamBuffer.trim();

      if (trailing && trailing !== turn.lastFinalText.trim()) {
        this.commitAssistantMessage(threadId, turn, turn.streamBuffer);
      }
    }

    const finalContent = turn.lastFinalText || turn.streamBuffer || undefined;

    this.releaseTurn(threadId, turn);
    this.emitSafe(turn, {
      sessionId: turn.sessionId,
      threadKey: turn.threadKey,
      kind:      content === 'graph_execution_aborted' ? 'stopped' : 'done',
      ...(finalContent ? { content: finalContent } : {}),
      turnId:    turn.turnId,
      timestamp: this.now(),
    });
  }

  private handleAssistantMessage(threadId: string, turn: ActiveTurnState, data: Record<string, any>): void {
    const kind = typeof data.kind === 'string' ? data.kind : '';

    if (kind === 'inline_file_reference' || kind === 'remote_a2a_card' || kind === 'tool' || kind === 'system') {
      return;
    }

    if (kind === 'tool_approval' || kind === 'tool_question') {
      this.sendStopRun(threadId);
      this.releaseTurn(threadId, turn);
      this.emitSafe(turn, {
        sessionId: turn.sessionId,
        threadKey: turn.threadKey,
        kind:      'error',
        code:      'FORBIDDEN',
        error:     'Interactive tool approvals and questions are not supported in Files App chat sessions.',
        turnId:    turn.turnId,
        timestamp: this.now(),
      });

      return;
    }

    if (kind === 'streaming') {
      const rawContent = typeof data.content === 'string' ? data.content : '';
      const cleaned = stripProtocolTags(rawContent);

      if (!cleaned || turn.streamBuffer === cleaned) {
        return;
      }

      turn.streamBuffer = cleaned;
      this.emitSafe(turn, {
        sessionId: turn.sessionId,
        threadKey: turn.threadKey,
        kind:      'delta',
        content:   cleaned,
        turnId:    turn.turnId,
        timestamp: this.now(),
      });

      return;
    }

    if (kind === 'streaming_complete') {
      const segment = turn.streamBuffer;

      if (segment.trim() && segment.trim() !== turn.lastFinalText.trim()) {
        this.commitAssistantMessage(threadId, turn, segment);
      } else {
        turn.streamBuffer = '';
      }

      return;
    }

    if (kind === 'error' || data.runEnded === true) {
      const rawError = typeof data.content === 'string'
        ? data.content
        : typeof data.error === 'string'
          ? data.error
          : 'Agent turn failed.';
      const errorText = stripProtocolTags(rawError).trim() || 'Agent turn failed.';

      this.releaseTurn(threadId, turn);
      this.emitSafe(turn, {
        sessionId: turn.sessionId,
        threadKey: turn.threadKey,
        kind:      'error',
        code:      'INTERNAL_ERROR',
        error:     errorText,
        turnId:    turn.turnId,
        timestamp: this.now(),
      });

      return;
    }

    if (kind === 'text' || kind === 'sulla' || kind === 'progress' || kind === '') {
      const rawContent = typeof data.content === 'string' ? data.content : '';
      const cleaned = stripProtocolTags(rawContent);

      if (!cleaned.trim()) {
        return;
      }

      if (cleaned.trim() === turn.lastFinalText.trim()) {
        turn.streamBuffer = '';

        return;
      }

      this.commitAssistantMessage(threadId, turn, cleaned);
    }
  }

  private commitAssistantMessage(threadId: string, turn: ActiveTurnState, text: string): void {
    const timestamp = this.now();

    turn.streamBuffer = '';
    turn.lastFinalText = text;
    this.pushLiveMessage(threadId, {
      id:        this.nextMessageId('fasst'),
      role:      'assistant',
      content:   text,
      createdAt: timestamp,
    });
    this.emitSafe(turn, {
      sessionId: turn.sessionId,
      threadKey: turn.threadKey,
      kind:      'message',
      content:   text,
      turnId:    turn.turnId,
      timestamp,
    });
  }

  private validateThreadKey(
    session: FilesAppSessionRecord,
    threadKey: string,
  ): { ok: false; code: 'INVALID_REQUEST' | 'FORBIDDEN'; error: string } | null {
    if (typeof threadKey !== 'string' || !THREAD_KEY_RE.test(threadKey)) {
      return this.fail('INVALID_REQUEST', 'threadKey must match /^[a-z0-9][a-z0-9_-]{0,47}$/.');
    }

    if (!session.manifest.chat.allowedThreadKeys.includes(threadKey)) {
      return this.fail('FORBIDDEN', `Thread key "${ threadKey }" is not allowed by this Files App manifest.`);
    }

    return null;
  }

  private sendStopRun(threadId: string): void {
    try {
      void this.ws.send(FILES_APP_CHAT_CHANNEL, {
        type:      'stop_run',
        data:      { threadId },
        timestamp: this.now(),
      });
    } catch {
      // Stop-run dispatch is best-effort during abort/teardown.
    }
  }

  private releaseTurn(threadId: string, turn: ActiveTurnState): void {
    if (this.activeTurns.get(threadId) === turn) {
      this.activeTurns.delete(threadId);
    }

    this.rateLimiter.releaseChatTurn(turn.grantId, turn.threadKey, turn.turnId);
    this.sleepHold.release(this.sleepHoldKey(threadId));
  }

  private emitSafe(turn: ActiveTurnState, event: FilesAppChatEvent): void {
    try {
      turn.emitEvent(event);
    } catch {
      // Event sink errors must not break relay state transitions.
    }
  }

  private pushLiveMessage(threadId: string, message: FilesAppChatMessage): void {
    const list = this.liveBuffers.get(threadId) ?? [];

    list.push(message);

    if (list.length > MAX_LIVE_MESSAGES_PER_THREAD) {
      list.splice(0, list.length - MAX_LIVE_MESSAGES_PER_THREAD);
    }

    this.liveBuffers.set(threadId, list);
  }

  private sanitizeMessages(messages: FilesAppChatMessage[]): FilesAppChatMessage[] {
    const out: FilesAppChatMessage[] = [];

    for (const msg of messages) {
      if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) {
        continue;
      }

      const withoutContext = msg.role === 'user'
        ? msg.content.replace(FILES_APP_CONTEXT_RE, '')
        : msg.content;
      const cleaned = stripProtocolTags(withoutContext).trim();

      if (!cleaned) {
        continue;
      }

      out.push({
        id:        msg.id,
        role:      msg.role,
        content:   cleaned,
        createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : 0,
      });
    }

    return out;
  }

  private mergeMessages(
    persisted: FilesAppChatMessage[],
    live: FilesAppChatMessage[],
  ): FilesAppChatMessage[] {
    if (!live.length) {
      return persisted;
    }

    const merged = [...persisted];
    const seenIds = new Set<string>();
    const seenByFingerprint = new Map<string, number[]>();

    const record = (msg: FilesAppChatMessage): void => {
      if (msg.id) {
        seenIds.add(msg.id);
      }

      const fp = `${ msg.role }|${ msg.content.trim() }`;
      const timestamps = seenByFingerprint.get(fp) ?? [];

      timestamps.push(msg.createdAt);
      seenByFingerprint.set(fp, timestamps);
    };

    for (const msg of persisted) {
      record(msg);
    }

    for (const msg of live) {
      if (msg.id && seenIds.has(msg.id)) {
        continue;
      }

      const fp = `${ msg.role }|${ msg.content.trim() }`;
      const existingTimestamps = seenByFingerprint.get(fp);
      const duplicate = Boolean(
        existingTimestamps &&
        existingTimestamps.some((ts) => ts === 0 || msg.createdAt === 0 || Math.abs(ts - msg.createdAt) <= MERGE_DEDUP_WINDOW_MS),
      );

      if (duplicate) {
        continue;
      }

      merged.push(msg);
      record(msg);
    }

    return merged;
  }

  private sleepHoldKey(threadId: string): string {
    return `files-app:${ threadId }`;
  }

  private nextMessageId(prefix: string): string {
    return `${ prefix }_${ this.now() }_${ randomBytes(3).toString('hex') }`;
  }

  private fail<C extends FilesAppErrorCode>(code: C, error: string): { ok: false; code: C; error: string } {
    return { ok: false, code, error };
  }
}
