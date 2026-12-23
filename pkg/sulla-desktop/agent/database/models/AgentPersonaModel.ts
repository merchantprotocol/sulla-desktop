// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// AgentPersonaService.ts
import { computed, reactive, ref } from 'vue';

import { createMessageDispatcher, type DispatchContext, type ProducerAwareChatMessage, type SpeakListener } from './MessageDispatcher';
import { AgentPersonaRegistry } from '../registry/AgentPersonaRegistry';

import { getWebSocketClientService, type WebSocketMessage } from '@pkg/agent/services/WebSocketClientService';
import { personaLogger as console } from '@pkg/agent/utils/agentLogger';

import type { ChatMessage, AgentRegistryEntry } from '../registry/AgentPersonaRegistry';
import { MessageWindow } from '@pkg/pages/chat/messages/MessageWindow';
import type { HumanSendDispatch, HumanSendReceipt } from '@pkg/shared/HumanSend';
import type { ResumeSnapshotTurn } from '@pkg/shared/ChatTurnResume';

export type PersonaTemplateId =
  | 'terminal'
  | 'industrial'
  | 'biosynthetic'
  | 'glass-core';

export type PersonaStatus = 'online' | 'idle' | 'busy' | 'offline';

export type PersonaEmotion =
  | 'focus'
  | 'industrious'
  | 'curiosity'
  | 'calm'
  | 'mystery'
  | 'joy'
  | 'confidence'
  | 'love'
  | 'anger'
  | 'fear'
  | 'sadness'
  | 'mischief';

export interface AgentPersonaState {
  agentId:   string;
  agentName: string;

  templateId: PersonaTemplateId;
  emotion:    PersonaEmotion;

  status: PersonaStatus;

  tokensPerSecond: number;
  temperature:     number;
  threadId?:       string;

  // Token tracking properties
  totalTokensUsed:       number;
  totalPromptTokens:     number;
  totalCompletionTokens: number;
  lastResponseTime:      number;
  averageResponseTime:   number;
  responseCount:         number;

  // Cost tracking properties (XAI Grok pricing)
  totalInputCost:  number;
  totalOutputCost: number;
  totalCost:       number;
}

export type PersonaAssetType = 'browser' | 'document';

export interface PersonaSidebarAsset {
  id:         string;
  type:       PersonaAssetType;
  title:      string;
  active:     boolean;
  skillSlug?: string;
  collapsed:  boolean;
  updatedAt:  number;
  url?:       string;
  content?:   string;
  refKey?:    string;
}

/** Builds identically stamped optimistic local user messages for fresh sends and mid-run injections. */
class LocalUserMessageFactory {
  constructor(private readonly now: () => number = Date.now) {}

  create(
    channelId: string,
    threadId: string | undefined,
    content: string,
    extraMetadata?: Record<string, unknown>,
    humanSend?: HumanSendDispatch,
  ): ChatMessage {
    const enqueuedAt = humanSend?.enqueuedAtMs;
    const createdAt = typeof enqueuedAt === 'number' && Number.isFinite(enqueuedAt) && enqueuedAt > 0
      ? enqueuedAt
      : this.now();
    const attachments = extraMetadata?.attachments as Array<{ type?: string; source?: { data?: string; media_type?: string } }> | undefined;
    const firstImage = attachments?.find(a => a?.type === 'image' && a?.source?.data);
    const sendId = typeof humanSend?.sendId === 'string' && humanSend.sendId ? humanSend.sendId : undefined;
    const message: ChatMessage = {
      id:        sendId ? `user_${ sendId }` : `user_${ createdAt }_${ Math.random().toString(36).slice(2, 8) }`,
      createdAt,
      channelId,
      threadId,
      role:      'user',
      content:   content || (firstImage ? '(image attached)' : '(attached)'),
      ...(extraMetadata?.voiceIdentity ? { voiceIdentity: extraMetadata.voiceIdentity as ChatMessage['voiceIdentity'] } : {}),
      ...(sendId ? { metadata: { inputProducerId: sendId, sendId } } : {}),
    };
    if (Array.isArray(extraMetadata?.fileReferences)) {
      message.fileReferences = extraMetadata.fileReferences as ChatMessage['fileReferences'];
    }
    if (firstImage?.source?.data) {
      message.image = {
        dataUrl:     `data:${ firstImage.source.media_type };base64,${ firstImage.source.data }`,
        contentType: firstImage.source.media_type,
      };
    }
    return message;
  }
}

export class AgentPersonaService {
  private readonly registry: AgentPersonaRegistry;
  private wsService = getWebSocketClientService();
  private readonly wsUnsub = new Map<string, () => void>();
  private readonly dispatcher = createMessageDispatcher();
  private localUserMessageFactory?: LocalUserMessageFactory;
  private readonly sendRetryDelays = [250, 750, 1500];

  readonly messages:     ProducerAwareChatMessage[] = reactive([]);
  /**
   * Monotonic signal for renderer consumers. Watching this scalar avoids a
   * deep traversal of the entire reactive transcript on every stream delta.
   */
  readonly messagesRevision = ref(0);
  private readonly toolRunIdToMessageId = new Map<string, string>();

  /**
   * Direct speak event listeners — allows VoicePipeline to receive speak events
   * without watching the messages array (lower latency, no deep watcher overhead).
   */
  private readonly speakListeners: SpeakListener[] = [];
  private readonly humanSendReceiptListeners = new Set<(receipt: HumanSendReceipt) => void>();
  private readonly resumeSnapshotListeners = new Map<string, Set<(turns: ResumeSnapshotTurn[]) => void>>();
  private readonly optimisticHumanSendIds = new Set<string>();

  graphRunning = ref(false);
  waitingForUser = ref(false);
  stopReason = ref<string | null>(null);

  /** Human-friendly verb describing what the agent is currently doing */
  currentActivity = ref('Thinking');

  readonly state = reactive<AgentPersonaState>({
    agentId:   'unit-01',
    agentName: 'UNIT_01',

    templateId: 'glass-core',
    emotion:    'calm',

    status: 'online',

    tokensPerSecond: 847,
    temperature:     0.7,

    // Token tracking initialization
    totalTokensUsed:       0,
    totalPromptTokens:     0,
    totalCompletionTokens: 0,
    lastResponseTime:      0,
    averageResponseTime:   0,
    responseCount:         0,

    // Cost tracking initialization (XAI Grok pricing)
    totalInputCost:  0,
    totalOutputCost: 0,
    totalCost:       0,
  });

  readonly emotionClass = computed(() => `persona-profile-${ this.state.emotion }`);

  /** Optional tab identifier — scopes localStorage keys so multiple tabs are independent */
  private readonly tabId?: string;

  constructor(registry: AgentPersonaRegistry, agentData?: AgentRegistryEntry, requestedAgentId?: string, tabId?: string) {
    this.registry = registry;
    this.tabId = tabId;

    if (agentData) {
      Object.assign(this.state, {
        agentId:         agentData.agentId,
        agentName:       agentData.agentName,
        templateId:      agentData.templateId,
        emotion:         agentData.emotion,
        status:          agentData.status,
        tokensPerSecond: agentData.tokensPerSecond ?? 847,
        temperature:     agentData.temperature ?? 0.7,
        totalTokensUsed: agentData.totalTokensUsed ?? 0,
      });
    } else if (requestedAgentId) {
      // No registry entry exists — use the requested ID so we connect on the right channel
      this.state.agentId = requestedAgentId;
      this.state.agentName = requestedAgentId;
    }

    // Connect immediately — this is the core fix
    this.connectAndListen();
  }

  // Browser/document asset tracking was removed. Tabs are now owned by the
  // main-process TabRegistry; the renderer mirrors them via `tabs:change` IPC
  // in useBrowserTabs. setAssetCollapsed / removeAsset remain as no-ops so
  // existing callers don't throw during the transition.
  setAssetCollapsed(_assetId: string, _collapsed: boolean): void {}
  removeAsset(_assetId: string): void {}

  private connectAndListen() {
    const id = this.state.agentId;
    if (this.wsUnsub.has(id)) return;

    console.log(`[AgentPersona:${ this.state.agentName }] Subscribing to WebSocket channel ${ id }`);

    // connect() is now gated behind the hub readiness probe — no need
    // for manual retry logic here; WebSocketConnection handles reconnects.
    this.wsService.connect(id);

    const unsub = this.wsService.onMessage(id, (msg: WebSocketMessage) => {
      this.handleWebSocketMessage(id, msg);
    });

    if (unsub) {
      this.wsUnsub.set(id, unsub);
      console.log(`[AgentPersona:${ this.state.agentName }] Message handler attached for ${ id }`);
    } else {
      console.error(`[AgentPersona:${ this.state.agentName }] Failed to attach message handler for ${ id }`);
    }
  }

  /** Resolves the factory lazily so prototype-built instances (`Object.create`) work without running the constructor. */
  private resolveLocalUserMessageFactory(): LocalUserMessageFactory {
    this.localUserMessageFactory ??= new LocalUserMessageFactory();
    return this.localUserMessageFactory;
  }

  // Kept old signature for compatibility, but agentId is now ignored (service owns its channel)
  async addUserMessage(_agentId: string, content: string, metadata?: Record<string, unknown>, humanSend?: HumanSendDispatch): Promise<boolean> {
    return this._addUserMessage(content, metadata, humanSend);
  }

  // Internal clean version
  private async _addUserMessage(content: string, extraMetadata?: Record<string, unknown>, humanSend?: HumanSendDispatch): Promise<boolean> {
    const hasAttachments = (Array.isArray(extraMetadata?.attachments) && (extraMetadata.attachments).length > 0)
      || (Array.isArray(extraMetadata?.fileReferences) && (extraMetadata.fileReferences).length > 0);
    if (!content.trim() && !hasAttachments) return false;

    const id = this.state.agentId;
    console.log(`[AgentPersonaService] _addUserMessage() — channel="${ id }", threadId="${ this.state.threadId || '(none)' }"`);
    this.stopReason.value = null;
    this.waitingForUser.value = false;
    this.currentActivity.value = 'Thinking';

    // Build local message with optional image preview for the chat UI
    const localMessage = this.resolveLocalUserMessageFactory().create(id, this.state.threadId, content, extraMetadata, humanSend);
    this.appendOptimisticHumanMessage(localMessage, humanSend);

    this.registry.setLoading(id, true);

    console.log(`[AgentPersonaService] _addUserMessage() — sending via WebSocket to channel="${ id }"...`);
    const result = await this.sendWithRetry(id, {
        type:      'user_message',
        data:      { role: 'user', content, threadId: this.state.threadId, metadata: extraMetadata, ...(humanSend ? { humanSend } : {}) },
        timestamp: Date.now(),
      });
    const delivered = result.delivered;
    console.log(`[AgentPersonaService] _addUserMessage() — WebSocket send result: delivered=${ delivered }`);

    if (!delivered) {
      console.warn(`[AgentPersonaService] Message delivery FAILED for channel="${ id }": ${ result.error }`);
      if (humanSend) this.removeOptimisticHumanMessage(humanSend.sendId);
      this.registry.setLoading(id, false);
      this.graphRunning.value = false;
      const failedAt = Date.now();
      this.messages.push({
        id:        `sys_${ failedAt }_delivery_fail`,
        createdAt: failedAt,
        channelId: id,
        threadId:  this.state.threadId,
        role:      'system',
        content:   `Sulla couldn't send that message (${ result.error }). Please send it again.`,
      });
      this.markMessagesChanged();
    }

    return delivered;
  }

  /**
   * Inject a message into the running graph's state without triggering a new
   * graph execution cycle.  The message is appended to state.messages so the
   * graph picks it up on its next natural loop iteration.
   *
   * If the backend cannot find a running state (race — graph already finished),
   * it falls back to a full dispatch which starts a new execution cycle.
   */
  async injectMessage(content: string, extraMetadata?: Record<string, unknown>, humanSend?: HumanSendDispatch): Promise<boolean> {
    const hasAttachments = (Array.isArray(extraMetadata?.attachments) && (extraMetadata.attachments).length > 0)
      || (Array.isArray(extraMetadata?.fileReferences) && (extraMetadata.fileReferences).length > 0);
    if (!content.trim() && !hasAttachments) return false;

    const id = this.state.agentId;
    console.log(`[AgentPersonaService] injectMessage() — channel="${ id }", threadId="${ this.state.threadId || '(none)' }"`);

    // Optimistic UI — push the user message locally so it appears in chat immediately
    const localMessage = this.resolveLocalUserMessageFactory().create(id, this.state.threadId, content, extraMetadata, humanSend);
    this.appendOptimisticHumanMessage(localMessage, humanSend);

    // Send inject_message — backend will push to state.messages without calling graph.execute()
    const result = await this.sendWithRetry(id, {
        type:      'inject_message',
        data:      { role: 'user', content, threadId: this.state.threadId, metadata: extraMetadata, ...(humanSend ? { humanSend } : {}) },
        timestamp: Date.now(),
      });
    const delivered = result.delivered;
    console.log(`[AgentPersonaService] injectMessage() — WebSocket send result: delivered=${ delivered }`);

    if (!delivered) {
      console.warn(`[AgentPersonaService] Inject delivery FAILED for channel="${ id }": ${ result.error }`);
      if (humanSend) this.removeOptimisticHumanMessage(humanSend.sendId);
      const failedAt = Date.now();
      this.messages.push({
        id: `sys_${ failedAt }_delivery_fail`, createdAt: failedAt, channelId: id, threadId: this.state.threadId,
        role: 'system', content: `Sulla couldn't send that message (${ result.error }). Please send it again.`,
      });
      this.markMessagesChanged();
    }

    return delivered;
  }

  private appendOptimisticHumanMessage(message: ChatMessage, humanSend?: HumanSendDispatch): void {
    if (humanSend && this.optimisticHumanSendIds.has(humanSend.sendId)) return;
    this.messages.push(message);
    if (humanSend) {
      this.optimisticHumanSendIds.add(humanSend.sendId);
      if (this.optimisticHumanSendIds.size > 2048) {
        const oldest = this.optimisticHumanSendIds.values().next().value as string | undefined;
        if (oldest) this.optimisticHumanSendIds.delete(oldest);
      }
    }
    // The reactive array updates the UI immediately. Do not bump the broad
    // transcript revision here: the adapter would rescan every history row
    // for this one append. The owning ChatInterface schedules persistence.
  }

  removeOptimisticHumanMessage(sendId: string): void {
    const messageId = `user_${ sendId }`;
    const index = this.messages.findIndex(message => message.id === messageId);
    this.optimisticHumanSendIds.delete(sendId);
    if (index < 0) return;
    this.messages.splice(index, 1);
    this.markMessagesChanged();
  }

  onHumanSendReceipt(listener: (receipt: HumanSendReceipt) => void): () => void {
    this.humanSendReceiptListeners.add(listener);
    return () => this.humanSendReceiptListeners.delete(listener);
  }

  /** Pull durable restart work for one thread; timeout is fail-open for live input. */
  requestResumeSnapshot(threadId: string, timeoutMs = 9_000): Promise<ResumeSnapshotTurn[]> {
    return new Promise(resolve => {
      const listeners = this.resumeSnapshotListeners.get(threadId) ?? new Set<(turns: ResumeSnapshotTurn[]) => void>();
      this.resumeSnapshotListeners.set(threadId, listeners);
      let settled = false;
      const finish = (turns: ResumeSnapshotTurn[]): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        listeners.delete(finish);
        if (!listeners.size) this.resumeSnapshotListeners.delete(threadId);
        resolve(turns);
      };
      listeners.add(finish);
      const timer = setTimeout(() => finish([]), timeoutMs);
      void this.wsService.send(this.state.agentId, {
        type: 'resume_snapshot', data: { threadId }, timestamp: Date.now(),
      }).then(delivered => { if (!delivered) finish([]) }).catch(() => finish([]));
    });
  }

  async cancelHumanSends(sendIds: string[]): Promise<boolean> {
    const bounded = [...new Set(sendIds)].filter(id => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)).slice(0, 100);
    if (!bounded.length) return true;
    let finish: (cancelled: boolean) => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const remaining = new Set(bounded);
    const receiptListener = (receipt: HumanSendReceipt): void => {
      if (!remaining.has(receipt.sendId)) return;
      if (receipt.status === 'deferred' || receipt.status === 'rejected') {
        finish(false);
      } else if (receipt.status === 'cancelled') {
        remaining.delete(receipt.sendId);
        if (!remaining.size) finish(true);
      }
    };
    const cancellation = new Promise<boolean>(resolve => {
      finish = cancelled => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.humanSendReceiptListeners.delete(receiptListener);
        resolve(cancelled);
      };
    });
    timer = setTimeout(() => finish(false), 1_800);
    timer.unref?.();
    this.humanSendReceiptListeners.add(receiptListener);
    try {
      const delivered = await this.wsService.send(this.state.agentId, {
        type: 'cancel_human_send',
        data: { threadId: this.state.threadId, sendIds: bounded },
        timestamp: Date.now(),
      });
      if (!delivered) finish(false);
      return await cancellation;
    } catch {
      finish(false);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      this.humanSendReceiptListeners.delete(receiptListener);
    }
  }

  /** The message bus assigns the message id, so callers send everything but `id`. */
  private async sendWithRetry(channelId: string, message: Omit<WebSocketMessage, 'id'>): Promise<{ delivered: boolean; error: string }> {
    let lastError = 'send was not accepted';
    for (let attempt = 0; attempt <= this.sendRetryDelays.length; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, this.sendRetryDelays[attempt - 1]));
      try {
        if (await this.wsService.send(channelId, message)) return { delivered: true, error: '' };
        lastError = 'send was not accepted';
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    return { delivered: false, error: lastError.slice(0, 160) };
  }

  private threadStorageKey(): string {
    const base = this.state.agentId;
    return this.tabId ? `chat_threadId_${ base }_${ this.tabId }` : `chat_threadId_${ base }`;
  }

  setThreadId(threadId: string): void {
    this.state.threadId = threadId;
    try {
      localStorage.setItem(this.threadStorageKey(), threadId);
    } catch { /* storage full or unavailable */ }
  }

  getThreadId(): string | undefined {
    return this.state.threadId;
  }

  restoreThreadId(): string | undefined {
    try {
      const saved = localStorage.getItem(this.threadStorageKey());
      if (saved) {
        this.state.threadId = saved;
        return saved;
      }
    } catch { /* unavailable */ }
    return undefined;
  }

  clearThreadId(): void {
    this.state.threadId = undefined;
    this.waitingForUser.value = false;
    try {
      localStorage.removeItem(this.threadStorageKey());
    } catch { /* unavailable */ }
  }

  /**
   * Register a listener for direct speak event delivery.
   * Returns an unsubscribe function.
   */
  addSpeakListener(cb: SpeakListener): () => void {
    this.speakListeners.push(cb);

    return () => {
      const idx = this.speakListeners.indexOf(cb);
      if (idx !== -1) this.speakListeners.splice(idx, 1);
    };
  }

  clearMessages(): void {
    this.messages.splice(0, this.messages.length);
    this.toolRunIdToMessageId.clear();
    this.markMessagesChanged();
  }

  async emitContinueRun(): Promise<boolean> {
    const id = this.state.agentId;
    this.stopReason.value = null;
    this.waitingForUser.value = false;
    this.graphRunning.value = true;
    this.registry.setLoading(id, true);

    let delivered: boolean;
    try {
      delivered = await this.wsService.send(id, {
        type:      'continue_run',
        timestamp: Date.now(),
      });
    } catch {
      delivered = false;
    }

    if (!delivered) {
      console.warn(`[AgentPersonaService] continue_run delivery failed for ${ id }`);
      this.registry.setLoading(id, false);
      this.graphRunning.value = false;
      const failedAt = Date.now();
      this.messages.push({
        id:        `sys_${ failedAt }_delivery_fail`,
        createdAt: failedAt,
        channelId: id,
        role:      'system',
        content:   'Could not resume the agent — the connection appears to be down. Please try again.',
      });
      this.markMessagesChanged();
    }

    return delivered;
  }

  async emitStopSignal(agentId: string): Promise<boolean> {
    console.log('[AgentPersonaModel] Emitting stop signal for agent:', agentId, 'tab:', this.tabId, 'thread:', this.state.threadId);
    let sent: boolean;
    try {
      // Send both ownership identifiers so the backend and logs can prove
      // which tab/thread requested the stop. The backend rejects unscoped
      // stops rather than treating the shared channel as run ownership.
      sent = await this.wsService.send(agentId, {
        type:      'stop_run',
        data:      { threadId: this.state.threadId, tabId: this.tabId },
        timestamp: Date.now(),
      });
    } catch {
      sent = false;
    }
    console.log('[AgentPersonaModel] Stop signal sent successfully:', sent);
    if (!sent) {
      console.warn(`[AgentPersonaService] Failed to send stop signal on ${ agentId }`);
    }

    return sent;
  }

  /** Idempotent — safe to call on every mount. No-ops if already listening. */
  startListening(): void {
    this.connectAndListen();
  }

  stopListening(agentIds?: string[]): void {
    // Unsubscribe message handlers but do NOT disconnect the shared WebSocket —
    // other services (FrontendGraphWebSocketService, etc.) share the same connection.
    const ids = agentIds?.length ? agentIds : [...this.wsUnsub.keys()];
    for (const agentId of ids) {
      const unsub = this.wsUnsub.get(agentId);
      if (unsub) {
        try {
          unsub();
        } catch {
          // ignore
        }
        this.wsUnsub.delete(agentId);
      }
    }
    this.waitingForUser.value = false;
  }

  /**
   * Extract thread_id from an incoming WebSocket message payload.
   * Backend messages use `thread_id` (snake_case) while some frontend-origin
   * messages use `threadId` (camelCase). We normalise both here.
   */
  private extractThreadId(msg: WebSocketMessage): string | undefined {
    if (msg.data && typeof msg.data === 'object') {
      const d = msg.data as any;
      return typeof d.thread_id === 'string'
        ? d.thread_id
        : typeof d.threadId === 'string'
          ? d.threadId
          : undefined;
    }
    return undefined;
  }

  /**
   * Route an incoming WebSocket message to the appropriate handler.
   *
   * This is the **chat-path** entry point for all WebSocket messages on this
   * persona's channel. For `workflow_execution_event` messages the canvas path
   * also consumes these directly inside `AgentRoutines.vue`.
   *
   * **Workflow events handled here** (creates/mutates `ChatMessage` objects
   * with `kind: 'workflow_node'`, rendered by `WorkflowNodeCard.vue`):
   * - `workflow_started` — creates a "Workflow Started" card (status: running)
   * - `node_started` — creates a running node card with nodeId + nodeLabel
   * - `node_completed` / `node_failed` / `node_waiting` — updates existing card
   * - `workflow_completed` / `workflow_failed` — updates the start card's status
   *
   * **Workflow events NOT handled here** (canvas-only):
   * - `edge_activated`, `node_thinking`
   *
   * The event payload originates from `Graph.emitPlaybookEvent()` in the main
   * process. Any changes to the payload shape must be reflected here AND in the
   * canvas-path dispatcher in `AgentRoutines.vue`.
   *
   * @param agentId The channel / agent ID this message arrived on
   * @param msg     The raw WebSocket message
   */
  private handleWebSocketMessage(agentId: string, msg: WebSocketMessage): void {
    // ── Thread-ID filtering ──────────────────────────────────────────
    const msgThreadId = this.extractThreadId(msg);
    const myThreadId = this.state.threadId;

    // Drop messages that don't carry a threadId when we already have an active thread.
    // This prevents stray workflow / backend messages from leaking into the chat.
    if (!msgThreadId && myThreadId) {
      // Allow protocol-level messages that never carry a threadId.
      const threadExempt = msg.type === 'thread_created' || msg.type === 'ack' ||
        msg.type === 'ping' || msg.type === 'pong' || msg.type === 'subscribe';

      if (!threadExempt) {
        // Inter-agent channel_message: route by toThreadId if present.
        // - toThreadId matches myThreadId → deliver to this tab
        // - no toThreadId → broadcast to all tabs (ambient notification)
        // - toThreadId set but differs → belongs to another tab, skip
        if (msg.type === 'chat_message' && (msg.data as any)?.kind === 'channel_message') {
          const toThreadId = (msg.data as any)?.toThreadId;
          if (toThreadId && toThreadId !== myThreadId) {
            return; // targeted to a different thread
          }
          // else: toThreadId matches or absent — fall through to dispatch
        } else {
          return;
        }
      }
    }

    if (msgThreadId && myThreadId && msgThreadId !== myThreadId) {
      return; // belongs to a different chat tab — ignore
    }

    if (msg.type === 'human_send_receipt') {
      const data = msg.data as Partial<HumanSendReceipt> | undefined;
      if (typeof data?.sendId === 'string' && typeof data.threadId === 'string'
          && (data.status === 'accepted' || data.status === 'cancelled' || data.status === 'rejected' || data.status === 'deferred')
          && (data.route === 'steer' || data.route === 'new_turn' || data.route === 'idle')
          && typeof data.enqueuedAtMs === 'number') {
        const receipt: HumanSendReceipt = {
          sendId: data.sendId,
          threadId: data.threadId,
          route: data.route,
          enqueuedAtMs: data.enqueuedAtMs,
          status: data.status,
          ...(data.path === 'injected' || data.path === 'queued' || data.path === 'sent_fresh' ? { path: data.path } : {}),
          ...(typeof data.deliveredLive === 'boolean' ? { deliveredLive: data.deliveredLive } : {}),
        };
        for (const listener of this.humanSendReceiptListeners) listener(receipt);
      }
      return;
    }

    if (msg.type === 'resume_snapshot_result') {
      const data = msg.data as { threadId?: unknown; turns?: unknown; failedTurns?: unknown } | undefined;
      const threadId = typeof data?.threadId === 'string' ? data.threadId : '';
      const turns = [
        ...(Array.isArray(data?.turns) ? data.turns as ResumeSnapshotTurn[] : []),
        ...(Array.isArray(data?.failedTurns) ? data.failedTurns as ResumeSnapshotTurn[] : []),
      ];
      for (const listener of [...(this.resumeSnapshotListeners.get(threadId) ?? [])]) listener(turns);
      return;
    }

    this.dispatcher.dispatch(this.getDispatchContext(), agentId, msgThreadId ?? '', msg);
    this.markMessagesChanged();
  }

  private markMessagesChanged(): void {
    const bounded = new MessageWindow().trim(this.messages);
    if (bounded.length !== this.messages.length) this.messages.splice(0, this.messages.length, ...bounded);
    this.messagesRevision.value++;
  }

  /**
   * Builds the DispatchContext that message handlers need to access shared state.
   */
  private getDispatchContext(): DispatchContext {
    return {
      messages:                  this.messages,
      graphRunning:              this.graphRunning,
      waitingForUser:            this.waitingForUser,
      stopReason:                this.stopReason,
      currentActivity:           this.currentActivity,
      registry:                  this.registry,
      toolRunIdToMessageId:      this.toolRunIdToMessageId,
      speakListeners:            this.speakListeners,
      setThreadId:     (id: string) => this.setThreadId(id),
      getThreadId:     () => this.getThreadId(),
      handleTokenInfo: (...args) => this.handleTokenInfo(...args),
      removeAsset:     (id: string) => this.removeAsset(id),
    };
  }

  /**
   * Handle token information from completed LLM response
   */
  private handleTokenInfo(
    tokens_used: number,
    prompt_tokens: number,
    completion_tokens: number,
    time_spent: number,
    threadId?: string,
    nodeId?: string,
  ): void {
    // XAI Grok pricing
    const costPerMillionInputTokens = 0.50; // $0.50 per 1M input tokens
    const costPerMillionOutputTokens = 1.50; // $1.50 per 1M output tokens

    // Calculate costs for this response
    const inputCost = (prompt_tokens * costPerMillionInputTokens) / 1000000;
    const outputCost = (completion_tokens * costPerMillionOutputTokens) / 1000000;
    const totalResponseCost = inputCost + outputCost;

    // Update token tracking properties
    this.state.totalTokensUsed += tokens_used;
    this.state.totalPromptTokens += prompt_tokens;
    this.state.totalCompletionTokens += completion_tokens;
    this.state.lastResponseTime = time_spent;
    this.state.responseCount++;

    // Update cost tracking properties
    this.state.totalInputCost += inputCost;
    this.state.totalOutputCost += outputCost;
    this.state.totalCost += totalResponseCost;

    // Calculate rolling average response time
    this.state.averageResponseTime =
      (this.state.averageResponseTime * (this.state.responseCount - 1) + time_spent) / this.state.responseCount;
  }

  set emotion(value: PersonaEmotion) {
    this.state.emotion = value;
  }

  get emotion(): PersonaEmotion {
    return this.state.emotion;
  }

  set templateId(value: PersonaTemplateId) {
    this.state.templateId = value;
  }

  get templateId(): PersonaTemplateId {
    return this.state.templateId;
  }

  set agentId(value: string) {
    this.state.agentId = value;
  }

  get agentId(): string {
    return this.state.agentId;
  }

  set agentName(value: string) {
    this.state.agentName = value;
  }

  get agentName(): string {
    return this.state.agentName;
  }

  set status(value: PersonaStatus) {
    this.state.status = value;
  }

  get status(): PersonaStatus {
    return this.state.status;
  }

  set tokensPerSecond(value: number) {
    this.state.tokensPerSecond = value;
  }

  get tokensPerSecond(): number {
    return this.state.tokensPerSecond;
  }

  set temperature(value: number) {
    this.state.temperature = value;
  }

  get temperature(): number {
    return this.state.temperature;
  }
}
