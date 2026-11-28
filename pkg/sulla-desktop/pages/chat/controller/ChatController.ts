// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/*
  ChatController — the SINGLE SOURCE OF TRUTH for one chat thread.

  Rules:
    • The controller is the only thing that mutates state.
    • Components read reactive refs/computed and dispatch commands.
    • All run-state transitions go through runStateMachine.ts.
    • Services (voice, attachments, transport) are private. Components
      never import services directly; they talk to the controller.
    • `serialize()` produces a ThreadState that can rehydrate the entire
      controller — used for multi-tab, history, and resumption.

  Instantiate one per thread. The ThreadRegistry tracks all live
  controllers so multiple threads can live in the same window.
*/

import { reactive, ref, computed, type Ref, type ComputedRef } from 'vue';
import type { UseCaseIntentMetadata } from '@pkg/shared/useCaseSuggestions';

import { EventBus, type ChatEvent, type Unsubscribe, type VoiceCommand } from './events';
import { nextRunState, type RunEvent } from './runStateMachine';
import { popoverClosed, defaultSlashCommands } from '../models/Command';
import { idle as runIdle, isRunning } from '../models/RunState';
import { emptyTokenUsage } from '../models/Thread';
import { voiceIdle } from '../models/VoiceState';
import { MessageWindow } from '../messages/MessageWindow';
import {
  type MessageId, type ArtifactId, type AttachmentId, type QueuedId, type ThreadId,
  newMessageId, newArtifactId, newThreadId, newQueuedId, newTurnId,
} from '../types/chat';

import type {
  Artifact, ArtifactKind, WorkflowPayload, HtmlPayload, CodePayload,
  Attachment,
  Message, UserMessage, SullaMessage, StreamingMessage, ThinkingMessage, ToolMessage,
  ToolApprovalMessage, ToolQuestionMessage, ToolQuestionAnswerItem, PatchMessage, PatchRevertMeta, ChannelMessage, SubAgentMessage,
  CitationMessage, MemoryMessage, ProactiveMessage, ErrorMessage,
  ModalState, ModelDescriptor, SidebarState, ConnectionState,
  PopoverState, SlashCommand, MentionTarget,
  QueuedMessage,
  RunState,
  Thread, ThreadState, TokenUsage,
  VoiceState,
} from '../models';

import { defaultChatHeartbeatConfig, normalizeChatHeartbeatConfig, type ChatHeartbeatConfig } from '@pkg/shared/chatHeartbeat';
import { newHumanSendId, type HumanSendDispatch, type HumanSendRoute, type HumanSendReceipt } from '@pkg/shared/HumanSend';

// ─── Defaults ─────────────────────────────────────────────────────
const DEFAULT_MODEL: ModelDescriptor = {
  id: '', name: 'Connect an AI', tier: 'hosted', ctx: '',
};

// ─── Controller options ───────────────────────────────────────────
export interface ChatControllerOptions {
  /** Initial snapshot — if provided, the controller hydrates from it. */
  hydrateFrom?: ThreadState;
  /** Controls how new messages are persisted. Omit to skip persistence. */
  persister?:   ThreadPersister;
  /** WS channel this thread lives on (e.g. 'sulla-desktop'). */
  channelId?:   string;
  /** Per-tab scoping key; used in persister. */
  tabId?:       string;
  /**
   * When set, `send()` fully delegates to this handler instead of
   * performing the default optimistic local append + runState transition.
   * Use this to wire the controller into a real backend (e.g. the
   * persona adapter); the backend is expected to emit messages back
   * into the controller via appendMessage / updateMessage.
   */
  sendHandler?: SendHandler;
}

export interface SendOptions {
  /** 'voice' for spoken turns — the backend answers in voice mode (<speak> for TTS). */
  inputSource?: 'voice';
  /** Content-free correlation id used only for voice lifecycle diagnostics. */
  voiceTurnId?: string;
  voiceIdentity?: { voiceId: string; voiceLabel: string; isOwner: boolean; score: number };
  /** Use case the user picked in the composer for this message. */
  useCaseIntent?: UseCaseIntentMetadata;
  /** Route this one message to an agent (an "Ask <agent>" chip). */
  agentId?: string;
  /** Internal idempotency and wait-correlation fields; composer callers omit these. */
  sendId?: string;
  route?: HumanSendRoute;
  enqueuedAtMs?: number;
  queueId?: string;
}

export type SendHandler = (
  text: string,
  attachments: Attachment[],
  opts?: SendOptions,
) => void | Promise<void>;

/**
 * Inject a user message into an in-flight graph run without interrupting
 * it. The message is appended to the agent's state.messages and picked up
 * on the next loop iteration, so the user can "chat during a run" without
 * stopping the graph. When the graph is idle, implementations should fall
 * back to a normal send.
 */
export type InjectHandler = (
  text: string,
  attachments: Attachment[],
  opts?: SendOptions,
) => void | Promise<void>;

export interface ThreadPersister {
  save(state: ThreadState): void | Promise<void>;
  load(id: ThreadId): ThreadState | null | Promise<ThreadState | null>;
  list(): ThreadState[] | Promise<ThreadState[]>;
  remove(id: ThreadId): void | Promise<void>;
}

// ─── Controller ───────────────────────────────────────────────────
/** Work blocks that show which agent and model produced them. */
const STAMPED_KINDS: readonly Message['kind'][] = ['thinking', 'tool', 'patch', 'error'];

export class ChatController {
  // ─── Reactive state — THE SINGLE SOURCE OF TRUTH ───────────────
  readonly thread:     Ref<Thread>;
  readonly runState:   Ref<RunState>;
  readonly queue:      Ref<QueuedMessage[]>;
  readonly staged:     Ref<Attachment[]>;
  readonly voice:      Ref<VoiceState>;
  readonly artifacts:  Ref<{ list: Artifact[]; activeId: ArtifactId | null }>;
  readonly popover:    Ref<PopoverState>;
  readonly modals:     Ref<ModalState>;
  readonly sidebar:    Ref<SidebarState>;
  readonly connection: Ref<ConnectionState>;
  readonly model:      Ref<ModelDescriptor>;
  readonly usage:      Ref<TokenUsage>;
  readonly heartbeat:  Ref<ChatHeartbeatConfig>;

  // Derived views — read-only computed helpers components can consume.
  readonly messages:       ComputedRef<Message[]>;
  readonly isRunning:      ComputedRef<boolean>;
  readonly hasQueue:       ComputedRef<boolean>;
  readonly activeArtifact: ComputedRef<Artifact | null>;
  readonly canSend:        ComputedRef<boolean>;

  // Events
  private readonly bus = new EventBus<ChatEvent>();
  on = this.bus.on.bind(this.bus);

  private readonly persister?: ThreadPersister;
  /** Set while this chat holds only a tail-only browser-cache view of a longer DB thread. */
  private partialHistory = false;
  private readonly channelId:  string;
  private readonly tabId?:     string;
  private messagePayloadUnits: number[] = [];
  private messageUserIndices: number[] = [];
  private messagePayloadTotal = 0;
  private readonly messageIndexById = new Map<MessageId, number>();
  private messageIndexOffset = 0;
  private messageIndexDirty = false;
  private sendHandler?:        SendHandler;
  private injectHandler?:      InjectHandler;
  private stopHandler?:        (sendIds: string[]) => void;
  private continueHandler?:    () => void;
  private cancelSendHandler?:  (sendIds: string[]) => void;
  private queuedSendDispatch:  Promise<void> = Promise.resolve();

  // Internal timers (voice interim, thinking tick, etc.) — kept as refs
  // on the instance so dispose() can clear them.
  private timers = new Set<ReturnType<typeof setInterval>>();

  constructor(opts: ChatControllerOptions = {}) {
    this.persister = opts.persister;
    this.channelId = opts.channelId ?? 'sulla-desktop';
    this.tabId = opts.tabId;
    this.sendHandler = opts.sendHandler;

    const initial: ThreadState = opts.hydrateFrom ?? this.fresh();

    const initialMessages = initial.partialHistory ? initial.thread.messages : new MessageWindow().trim(initial.thread.messages);
    this.thread = ref(initialMessages.length === initial.thread.messages.length
      ? initial.thread
      : { ...initial.thread, messages: initialMessages });
    this.rebuildMessageWindowMetrics(initialMessages);
    this.rebuildMessageIndex(initialMessages);
    // Never resurrect a non-idle runState from a persisted snapshot (process
    // restart left it stuck on 'thinking' etc.). The backend drives
    // runState live; an idle start is always correct.
    this.runState = ref(runIdle());
    this.queue = ref(initial.queue.map(message => ({
      ...message,
      sendId: message.sendId ?? newHumanSendId(),
      route: message.route ?? (message.useCaseIntent || message.agentId ? 'new_turn' : 'steer'),
      deliveryStatus: message.deliveryStatus ?? 'pending',
      enqueuedAtMs: message.enqueuedAtMs ?? message.queuedAt,
    })));
    this.staged = ref([...initial.staged]);
    this.voice = ref(initial.voice);
    this.artifacts = ref(this.restoreArtifacts(initial));
    this.popover = ref(initial.popover);
    this.modals = ref(initial.modals);
    this.sidebar = ref(initial.sidebar);
    this.connection = ref(initial.connection);
    this.model = ref(initial.model);
    this.partialHistory = initial.partialHistory === true;
    this.usage = ref(emptyTokenUsage());
    this.heartbeat = ref(normalizeChatHeartbeatConfig(initial.heartbeat ?? defaultChatHeartbeatConfig()));

    this.messages = computed(() => this.thread.value.messages);
    this.isRunning = computed(() => isRunning(this.runState.value));
    this.hasQueue = computed(() => this.queue.value.length > 0);
    this.activeArtifact = computed(() => {
      const id = this.artifacts.value.activeId;
      return id ? (this.artifacts.value.list.find(a => a.id === id) ?? null) : null;
    });
    this.canSend = computed(() => true);  // Always allowed; queued when running.

    if (opts.hydrateFrom) this.bus.emit({ kind: 'threadHydrated', threadId: this.thread.value.id });
  }

  /**
   * Reset this controller to a fresh thread in place. Used for /clear,
   * /new, and the context menu's New Chat action. All controller-owned
   * state is wiped; adapters/services should observe the reset via
   * existing watchers or be notified separately.
   */
  newChat(): void {
    const blank = this.fresh();
    this.olderPagesLoaded = 0;
    this.partialHistory = false;
    this.thread.value = blank.thread;
    this.rebuildMessageWindowMetrics(blank.thread.messages);
    this.rebuildMessageIndex(blank.thread.messages);
    this.runState.value = blank.runState;
    this.queue.value = [];
    this.staged.value = [];
    this.voice.value = blank.voice;
    this.artifacts.value = { list: [], activeId: null };
    this.popover.value = blank.popover;
    this.modals.value = blank.modals;
    this.heartbeat.value = blank.heartbeat ?? defaultChatHeartbeatConfig();
    this.bus.emit({ kind: 'threadHydrated', threadId: this.thread.value.id });
  }

  // ─── Lifecycle ──────────────────────────────────────────────────
  dispose(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
    this.bus.clear();
  }

  // ─── Send / queue ────────────────────────────────────────────────
  readonly remoteDiscoveries = ref<import('../models/Thread').RemoteDiscoveredThread[]>([]);
  openRemoteDiscovery?: (threadId: string) => void;
  remoteDraftSelected = false;
  remoteStop?: () => void;

  send(text: string, attachments: Attachment[] = [], opts: SendOptions = {}): void {
    // Voice, queue, and other non-composer entry points must not reach the local graph.
    if (this.remoteDraftSelected || this.thread.value.remote) return;
    if (isRunning(this.runState.value)) {
      const queued = this.queueMessage(text, attachments, opts);
      if (queued && (this.sendHandler || this.injectHandler)) this.enqueueQueuedDispatch(queued.id);
      return;
    }
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    const send: HumanSendDispatch = {
      sendId: opts.sendId ?? newHumanSendId(),
      route: 'idle',
      enqueuedAtMs: opts.enqueuedAtMs ?? Date.now(),
    };
    const sendOptions = { ...opts, ...send };

    // Delegation mode — the backend owns message creation & runState.
    // Clear local staging so the composer resets; everything else flows
    // back in through the adapter's sync.
    if (this.sendHandler) {
      this.staged.value = [];
      this.autoTitleFromFirstUserMessage(trimmed);
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('sulla:send-hop-controller', { detail: performance.now() }));
      // Save the accepted title and cleared staging; otherwise a cached "New chat" wins at restart.
      this.persist();
      this.sendHandler(trimmed || '(attached)', attachments, sendOptions);
      return;
    }

    const userMsg: UserMessage = {
      id:          newMessageId(),
      kind:        'user',
      createdAt:   Date.now(),
      turnId:      newTurnId(),
      text:        trimmed,
      attachments: attachments.map(a => ({ id: a.id, name: a.name, size: a.size, kind: a.kind, fileRef: a.fileRef })),
    };
    this.appendMessage(userMsg);
    this.staged.value = [];  // clear staging after send
    this.autoTitleFromFirstUserMessage(trimmed);

    // Kick off a thinking phase; Transport will drive the rest.
    this.transitionRun({ type: 'send', messageId: userMsg.id });
    this.persist();
  }

  /** Swap the send handler after construction — used when the adapter
   *  attaches post-controller-create. */
  setSendHandler(h: SendHandler | undefined): void {
    this.sendHandler = h;
  }

  /** Swap the inject handler after construction. Fires when the user
   *  hits "Send now" (▶) on a queued message while the graph is running.
   *  Adapters should route this to ChatInterface.injectMessage so the
   *  message is appended to state.messages without starting a new run. */
  setInjectHandler(h: InjectHandler | undefined): void {
    this.injectHandler = h;
  }

  queueMessage(text: string, attachments: Attachment[] = [], opts: SendOptions = {}): QueuedMessage | undefined {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return undefined;
    const queuedAt = Date.now();
    const id = newQueuedId();
    const q: QueuedMessage = {
      id,
      sendId:      opts.sendId ?? newHumanSendId(),
      route:       opts.route ?? (opts.useCaseIntent || opts.agentId ? 'new_turn' : 'steer'),
      deliveryStatus: 'pending',
      enqueuedAtMs: opts.enqueuedAtMs ?? queuedAt,
      text:        trimmed,
      attachments: [...attachments],
      queuedAt,
      ...(opts.inputSource ? { inputSource: opts.inputSource } : {}),
      ...(opts.voiceTurnId ? { voiceTurnId: opts.voiceTurnId } : {}),
      ...(opts.voiceIdentity ? { voiceIdentity: opts.voiceIdentity } : {}),
      ...(opts.useCaseIntent ? { useCaseIntent: opts.useCaseIntent } : {}),
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
    };
    this.queue.value = [...this.queue.value, q];
    const submitted = new Set(attachments.map(attachment => attachment.id));
    this.staged.value = this.staged.value.filter(attachment => !submitted.has(attachment.id));
    this.persist();
    return q;
  }

  injectQueuedMessage(id: QueuedId): void {
    const q = this.queue.value.find(m => m.id === id);
    if (!q) return;
    if (q.deliveryStatus === 'delivering') return;
    this.updateQueuedMessage(id, q.cancelledByStop
      ? { cancelledByStop: false, sendId: newHumanSendId(), enqueuedAtMs: Date.now(), queuedAt: Date.now() }
      : { cancelledByStop: false });
    this.enqueueQueuedDispatch(id);
  }

  removeQueuedMessage(id: QueuedId): void {
    const removed = this.queue.value.find(m => m.id === id);
    if (removed?.deliveryStatus === 'delivering') this.cancelSendHandler?.([removed.sendId]);
    this.queue.value = this.queue.value.filter(m => m.id !== id);
    this.persist();
  }

  moveQueuedMessage(id: QueuedId, direction: 'up' | 'down'): void {
    const arr = [...this.queue.value];
    const i = arr.findIndex(m => m.id === id);
    if (i < 0) return;
    const j = direction === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= arr.length) return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    this.queue.value = arr;
    this.persist();
  }

  clearQueue(): void {
    const inFlight = this.queue.value.filter(message => message.deliveryStatus === 'delivering').map(message => message.sendId);
    if (inFlight.length) this.cancelSendHandler?.(inFlight);
    this.queue.value = [];
    this.persist();
  }

  /** Drains the first queued message if no run is active. */
  drainQueueIfIdle(): void {
    if (isRunning(this.runState.value)) return;
    // Never drain while a tool_question / tool_approval card is still
    // waiting on the user. The backend is parked on ApprovalService and
    // the card is the only surface that can unblock it — kicking off a
    // new user turn here races the pending card and makes it look like
    // "ask_user_question never showed up" (the card is scrolled off /
    // overwritten by the next turn).
    const hasPendingGate = this.thread.value.messages.some((m) => {
      if (m.kind === 'tool_question') return (m).status === 'pending';
      if (m.kind === 'tool_approval') return (m).decision === 'pending';
      return false;
    });
    if (hasPendingGate) return;
    const first = this.queue.value.find(message => message.deliveryStatus === 'pending' && !message.cancelledByStop);
    if (!first) return;
    this.injectQueuedMessage(first.id);
  }

  // ─── Run control ────────────────────────────────────────────────
  stop(): void {
    if (this.thread.value.remote) { this.remoteStop?.(); return }
    if (this.remoteDraftSelected) return;
    const inFlight = this.queue.value.filter(message => message.deliveryStatus === 'delivering');
    this.queue.value = this.queue.value.map(message => ({
      ...message,
      ...(message.deliveryStatus === 'delivering' ? { deliveryStatus: 'pending' as const } : {}),
      cancelledByStop: true,
    }));
    this.persist();
    this.stopHandler?.(inFlight.map(message => message.sendId));
    this.transitionRun({ type: 'stop' });
  }

  continueRun(): void {
    if (this.remoteDraftSelected || this.thread.value.remote) return;
    this.continueHandler?.();
    this.transitionRun({ type: 'continue' });
  }

  /** Adapter hook — set after construction so backend stop/continue flow through. */
  setRunHandlers(handlers: { onStop?: (sendIds: string[]) => void; onContinue?: () => void; onCancelSends?: (sendIds: string[]) => void }): void {
    this.stopHandler = handlers.onStop;
    this.continueHandler = handlers.onContinue;
    this.cancelSendHandler = handlers.onCancelSends;
  }

  /** Remove a pending queue row only after a correlated backend acceptance receipt. */
  acknowledgeHumanSend(receipt: HumanSendReceipt): void {
    const queued = this.queue.value.find(message => message.sendId === receipt.sendId);
    if (!queued) return;
    if (receipt.status === 'accepted') {
      this.queue.value = this.queue.value.filter(message => message.sendId !== receipt.sendId);
    } else {
      this.updateQueuedMessage(queued.id, { deliveryStatus: 'pending', cancelledByStop: true });
    }
    this.persist();
  }

  private updateQueuedMessage(id: QueuedId, patch: Partial<QueuedMessage>): void {
    this.queue.value = this.queue.value.map(message => message.id === id ? { ...message, ...patch } : message);
    this.persist();
  }

  private enqueueQueuedDispatch(id: QueuedId): void {
    this.queuedSendDispatch = this.queuedSendDispatch
      .catch(() => undefined)
      .then(() => this.dispatchQueuedMessage(id));
  }

  private async dispatchQueuedMessage(id: QueuedId): Promise<void> {
    const queued = this.queue.value.find(message => message.id === id);
    if (!queued || queued.cancelledByStop || queued.deliveryStatus === 'delivering') return;
    const running = isRunning(this.runState.value);
    const route: HumanSendRoute = running
      ? (queued.useCaseIntent || queued.agentId ? 'new_turn' : 'steer')
      : 'idle';
    const options: SendOptions = {
      sendId: queued.sendId,
      route,
      enqueuedAtMs: queued.enqueuedAtMs,
      queueId: String(queued.id),
      ...(queued.inputSource ? { inputSource: queued.inputSource } : {}),
      ...(queued.voiceTurnId ? { voiceTurnId: queued.voiceTurnId } : {}),
      ...(queued.voiceIdentity ? { voiceIdentity: queued.voiceIdentity } : {}),
      ...(queued.useCaseIntent ? { useCaseIntent: queued.useCaseIntent } : {}),
      ...(queued.agentId ? { agentId: queued.agentId } : {}),
    };
    this.updateQueuedMessage(id, { deliveryStatus: 'delivering', route });
    try {
      if (route === 'steer' && this.injectHandler) {
        this.autoTitleFromFirstUserMessage(queued.text);
        await this.injectHandler(queued.text, [...queued.attachments], options);
      } else if (this.sendHandler) {
        this.autoTitleFromFirstUserMessage(queued.text);
        await this.sendHandler(queued.text || '(attached)', [...queued.attachments], options);
      } else {
        this.updateQueuedMessage(id, { deliveryStatus: 'pending' });
      }
    } catch {
      const latest = this.queue.value.find(message => message.id === id);
      if (latest && !latest.cancelledByStop) this.updateQueuedMessage(id, { deliveryStatus: 'pending' });
    }
  }

  private async deleteMessagesDurably(messageIds: MessageId[]): Promise<void> {
    const threadId = this.thread.value.id;
    const { ipcRenderer } = await import('@pkg/utils/ipcRenderer');
    await ipcRenderer.invoke('chat-messages:delete-messages', { threadId, messageIds: messageIds.map(String) });
  }

  // ─── Message CRUD ───────────────────────────────────────────────
  private olderPagesLoaded = 0;

  prependOlder(messages: Message[]): void {
    const ids = new Set(this.thread.value.messages.map(message => message.id));
    const older = messages.filter(message => {
      if (ids.has(message.id)) return false;
      ids.add(message.id);
      return true;
    });
    if (!older.length) return;
    this.olderPagesLoaded++;
    this.thread.value = { ...this.thread.value, messages: [...older, ...this.thread.value.messages], updatedAt: Date.now() };
    this.rebuildMessageWindowMetrics(this.thread.value.messages);
    this.rebuildMessageIndex(this.thread.value.messages);
  }

  releaseOlderPages(): void {
    if (!this.olderPagesLoaded) return;
    this.olderPagesLoaded = 0;
    const messages = new MessageWindow().trim(this.thread.value.messages);
    this.thread.value = { ...this.thread.value, messages };
    this.rebuildMessageWindowMetrics(messages);
    this.rebuildMessageIndex(messages);
  }

  appendMessage(m: Message): void {
    m = this.stampAuthor(m);
    const messages = this.thread.value.messages;
    if (this.messageIndexDirty) this.rebuildMessageIndex(messages);
    const index = messages.length;
    messages.push(m);
    const units = this.messagePayloadUnitsOf(m);
    this.messagePayloadUnits.push(units);
    this.messagePayloadTotal += units;
    if (this.isUserMessage(m)) this.messageUserIndices.push(index);
    this.messageIndexById.set(m.id, this.messageIndexOffset + index);
    if (!this.olderPagesLoaded) this.trimMessageWindowAfterAppend(messages);
    this.thread.value = {
      ...this.thread.value,
      messages,
      updatedAt: Date.now(),
    };
    this.bus.emit({ kind: 'messageAppended', threadId: this.thread.value.id, message: m });
  }

  /**
   * Record which agent and model produced a work block as it arrives, so the
   * label stays true after a later model switch. Only live arrivals are
   * stamped: history restored on load keeps whatever it was saved with.
   */
  private stampAuthor(m: Message): Message {
    if (m.by || !STAMPED_KINDS.includes(m.kind) || Math.abs(Date.now() - m.createdAt) > 2 * 60_000) return m;
    const agent = this.thread.value.agentId ?? undefined;
    // An empty model id means the picker shows "Default"/"Auto", a label and
    // not a model: use the agent's own configured model, else leave it out.
    const model = this.model.value.id ? this.model.value.name : (agent && this.agentModelOf?.(agent)) || undefined;
    return { ...m, by: { agent, model } } as Message;
  }

  /** The model an agent is configured to run on; set by the page that owns the agent list. */
  agentModelOf?: (agentId: string) => string | null | undefined;

  /** Persist a completed batch append, such as backend-thread hydration. */
  persistThread(): void {
    this.persist();
  }

  appendHeartbeat(m: Message): void {
    this.appendMessage(m);
    this.persist();
  }

  setHeartbeat(config: ChatHeartbeatConfig): void {
    this.heartbeat.value = normalizeChatHeartbeatConfig(config);
    this.persist();
  }

  /**
   * Saves a heartbeat exactly as the backend scheduler confirmed it, including the real start
   * and six-hour deadline. Tab state must never hold an enabled heartbeat without its deadline:
   * re-registering one after a crash would open a fresh six-hour window.
   */
  confirmHeartbeat(status: ChatHeartbeatConfig): void {
    this.setHeartbeat({
      intervalMinutes: status.intervalMinutes, message: status.message,
      startedAt: status.startedAt ?? null, expiresAt: status.expiresAt ?? null, setBy: status.setBy,
    });
  }

  setBackendThreadId(threadId: string): void {
    if (!threadId || this.thread.value.backendThreadId === threadId) return;
    this.thread.value = { ...this.thread.value, backendThreadId: threadId, updatedAt: Date.now() };
    this.persist();
  }

  updateMessage<T extends Message>(id: MessageId, patch: Partial<T>, knownIndex?: number): void {
    const messages = this.thread.value.messages;
    const idx = knownIndex !== undefined && messages[knownIndex]?.id === id
      ? knownIndex
      : knownIndex === undefined ? this.messageIndexOf(id) : -1;
    if (idx < 0) return;
    const previous = messages[idx];
    const updated = { ...previous, ...patch } as Message;
    messages[idx] = updated;
    if (this.isUserMessage(previous) !== this.isUserMessage(updated)) {
      this.rebuildMessageWindowMetrics(messages);
    } else {
      const units = this.messagePayloadUnitsOf(updated);
      this.messagePayloadTotal += units - this.messagePayloadUnits[idx];
      this.messagePayloadUnits[idx] = units;
      this.trimMessageWindowAfterAppend(messages);
    }
    this.thread.value = { ...this.thread.value, messages, updatedAt: Date.now() };
    this.bus.emit({ kind: 'messageUpdated', threadId: this.thread.value.id, messageId: id, patch });
  }

  /** O(1) lookup used by renderer synchronization without rescanning long transcripts. */
  messageIndexOf(id: MessageId): number | undefined {
    const messages = this.thread.value.messages;
    if (this.messageIndexDirty) this.rebuildMessageIndex(messages);
    const absolute = this.messageIndexById.get(id);
    if (absolute === undefined) return undefined;
    const index = absolute - this.messageIndexOffset;
    if (messages[index]?.id === id) return index;
    this.rebuildMessageIndex(messages);
    const rebuiltAbsolute = this.messageIndexById.get(id);
    return rebuiltAbsolute === undefined ? undefined : rebuiltAbsolute - this.messageIndexOffset;
  }

  private rebuildMessageWindowMetrics(messages: readonly Message[]): void {
    this.messagePayloadUnits = [];
    this.messageUserIndices = [];
    this.messagePayloadTotal = 0;
    messages.forEach((message, index) => {
      const units = this.messagePayloadUnitsOf(message);
      this.messagePayloadUnits.push(units);
      this.messagePayloadTotal += units;
      if (this.isUserMessage(message)) this.messageUserIndices.push(index);
    });
  }

  private rebuildMessageIndex(messages: readonly Message[]): void {
    this.messageIndexById.clear();
    messages.forEach((message, index) => this.messageIndexById.set(message.id, index));
    this.messageIndexOffset = 0;
    this.messageIndexDirty = false;
  }

  private isUserMessage(message: Message): boolean {
    return message.kind === 'user';
  }

  private messagePayloadUnitsOf(message: Message): number {
    let units = 0;
    for (const [key, value] of Object.entries(message)) {
      if (typeof value === 'string') units += key.length + value.length;
      else if (value && typeof value === 'object') {
        try { units += JSON.stringify(value).length; } catch { /* ignore malformed cyclic payloads */ }
      }
    }
    return units;
  }

  /** Incremental counterpart to MessageWindow.trim for append/update hot paths. */
  private trimMessageWindowAfterAppend(messages: Message[]): void {
    if (this.messageUserIndices.length <= MessageWindow.MAX_TURNS
        && this.messagePayloadTotal <= MessageWindow.MAX_PAYLOAD_UNITS) return;

    let start = this.messageUserIndices.length > MessageWindow.MAX_TURNS
      ? this.messageUserIndices[this.messageUserIndices.length - MessageWindow.MAX_TURNS]
      : 0;
    let remainingUnits = this.messagePayloadTotal;
    for (let index = 0; index < start; index++) remainingUnits -= this.messagePayloadUnits[index] ?? 0;
    while (remainingUnits > MessageWindow.MAX_PAYLOAD_UNITS && start < messages.length) {
      remainingUnits -= this.messagePayloadUnits[start] ?? 0;
      start++;
    }
    if (!start) return;

    for (let index = 0; index < start; index++) this.messageIndexById.delete(messages[index].id);
    messages.splice(0, start);
    this.messagePayloadUnits.splice(0, start);
    this.messageUserIndices = this.messageUserIndices.filter(index => index >= start).map(index => index - start);
    this.messagePayloadTotal = Math.max(0, remainingUnits);
    this.messageIndexOffset += start;
  }

  /**
   * Drop repeated copies of the same message id, keeping the first. Older
   * builds re-appended backend messages already restored from the local save,
   * leaving duplicate cards that a by-id update could never reach.
   */
  removeDuplicateMessages(): void {
    const ids = new Set<MessageId>();
    const unique = this.thread.value.messages.filter(m => !ids.has(m.id) && ids.add(m.id));
    if (unique.length === this.thread.value.messages.length) return;
    this.thread.value = { ...this.thread.value, messages: unique, updatedAt: Date.now() };
    this.rebuildMessageWindowMetrics(unique);
    this.rebuildMessageIndex(unique);
    this.persist();
  }

  removeMessage(id: MessageId): void {
    if (this.thread.value.remote) return;
    void this.deleteMessagesDurably([id]);
    this.thread.value = {
      ...this.thread.value,
      messages:  this.thread.value.messages.filter(m => m.id !== id),
      updatedAt: Date.now(),
    };
    this.rebuildMessageWindowMetrics(this.thread.value.messages);
    this.rebuildMessageIndex(this.thread.value.messages);
    this.bus.emit({ kind: 'messageRemoved', threadId: this.thread.value.id, messageId: id });
  }

  editMessage(id: MessageId, text: string): void {
    if (this.thread.value.remote) return;
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (msg?.kind !== 'user') return;
    this.updateMessage<UserMessage>(id, { text });
    // (Re-running from this point is the caller's responsibility.)
  }

  regenerate(fromId: MessageId): void {
    if (this.remoteDraftSelected || this.thread.value.remote) return;
    // Find the last user message at-or-before fromId and re-send from there.
    const msgs = this.thread.value.messages;
    const idx = msgs.findIndex(m => m.id === fromId);
    if (idx < 0) return;
    let userIdx = idx;
    while (userIdx >= 0 && msgs[userIdx].kind !== 'user') userIdx--;
    if (userIdx < 0) return;
    const user = msgs[userIdx] as UserMessage;
    const removedIds = msgs.slice(userIdx + 1).map(message => message.id);
    if (removedIds.length) void this.deleteMessagesDurably(removedIds);
    this.thread.value = {
      ...this.thread.value,
      messages:  msgs.slice(0, userIdx + 1),
      updatedAt: Date.now(),
    };
    this.rebuildMessageWindowMetrics(this.thread.value.messages);
    this.rebuildMessageIndex(this.thread.value.messages);
    this.transitionRun({ type: 'send', messageId: user.id });
    this.persist();
  }

  togglePin(id: MessageId): void {
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (!msg) return;
    this.updateMessage(id, { pinned: !msg.pinned });
  }

  /** Pin the last Sulla reply. No-op if there isn't one. */
  pinLastReply(): MessageId | null {
    const msgs = this.thread.value.messages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].kind === 'sulla') {
        this.togglePin(msgs[i].id);
        return msgs[i].id;
      }
    }
    return null;
  }

  /** Returns every pinned message in the current thread, newest first. */
  pinnedMessages(): Message[] {
    return this.thread.value.messages.filter(m => m.pinned);
  }

  /**
   * Build a fresh ThreadState whose messages are a slice of this thread
   * up to (and including) `fromId`. Used by /fork. The caller (typically
   * the registry) is responsible for activating the new thread.
   */
  forkSnapshot(fromId?: MessageId): ThreadState {
    const msgs = this.thread.value.messages;
    const endIdx = fromId
      ? msgs.findIndex(m => m.id === fromId)
      : msgs.length - 1;
    const slice = endIdx >= 0 ? msgs.slice(0, endIdx + 1) : [...msgs];

    const forkedThread: Thread = {
      id:        newThreadId(),
      title:     `${ this.thread.value.title || 'Untitled' } · fork`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages:  slice.map(m => ({ ...m })),  // defensive copy
    };
    const snap = this.serialize();
    return {
      ...snap,
      thread:            forkedThread,
      runState:          runIdle(),
      queue:             [],
      staged:            [],
      voice:             voiceIdle(),
      artifacts:         [],
      activeArtifactId:  null,
      popover:           popoverClosed(),
      modals:            { which: null },
      heartbeat:         defaultChatHeartbeatConfig(),
    };
  }

  // ─── Patch actions ──────────────────────────────────────────────
  applyPatch(id: MessageId): void {
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (msg?.kind !== 'patch') return;
    this.updateMessage<PatchMessage>(id, { state: 'applied' });
    this.bus.emit({ kind: 'patchApplied', threadId: this.thread.value.id, messageId: id });
  }

  rejectPatch(id: MessageId): void {
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (msg?.kind !== 'patch') return;
    this.updateMessage<PatchMessage>(id, { state: 'rejected' });
  }

  /**
   * Ask the main process to revert a post-hoc patch (undo the Edit/Write that
   * produced it) and flip the PatchMessage to 'rejected' on success.
   * No-op for patches without `revertMeta`. Throws if the IPC call fails so
   * the PatchBlock can restore its button state.
   */
  async revertPatch(id: MessageId, revertMeta: PatchRevertMeta): Promise<void> {
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (msg?.kind !== 'patch') return;

    // Dynamic import avoids pulling electron/ipcRenderer into the main
    // controller module — keeps the unit tests (which run without Electron)
    // hermetic. The import only fires when a user actually clicks Revert.
    const { ipcRenderer } = await import('@pkg/utils/ipcRenderer');
    const result = await ipcRenderer.invoke('patch:revert' as any, revertMeta) as
      | { ok: true }
      | { ok: false; error: string };

    if (!result?.ok) {
      throw new Error(result?.error || 'revert failed');
    }
    this.updateMessage<PatchMessage>(id, { state: 'rejected' });
  }

  // ─── Tool approval ──────────────────────────────────────────────
  // Flips the transcript card's `decision` and fans out a bus event so
  // the outer app can forward the resolution to whichever backend piece
  // is awaiting it (via ipcRenderer.invoke('approval:resolve')). The
  // controller itself stays transport-free.
  approveTool(id: MessageId, note?: string): void {
    this.resolveToolApproval(id, 'approved', note);
  }

  denyTool(id: MessageId, note?: string): void {
    this.resolveToolApproval(id, 'denied', note);
  }

  private resolveToolApproval(id: MessageId, decision: 'approved' | 'denied', note?: string): void {
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (msg?.kind !== 'tool_approval') return;
    const approvalMsg = msg;
    if (!approvalMsg.approvalId) {
      this.updateMessage<ToolApprovalMessage>(id, { decision });
      this.transitionRun({ type: 'approvalResolved' });
    }
    if (approvalMsg.approvalId) {
      this.bus.emit({
        kind:       'toolApprovalResolved',
        threadId:   this.thread.value.id,
        messageId:  id,
        approvalId: approvalMsg.approvalId,
        decision,
        note,
      });
    }
  }

  // ─── Tool question ──────────────────────────────────────────────
  // Flips the transcript card's `status` to 'answered' and fans out a bus
  // event so the adapter can forward the answer to the backend tool that's
  // awaiting it (via ipcRenderer.invoke('question:resolve')). Mirrors the
  // approval round-trip; the controller stays transport-free.
  answerQuestion(id: MessageId, answers: ToolQuestionAnswerItem[]): void {
    const msg = this.thread.value.messages.find(m => m.id === id);
    if (msg?.kind !== 'tool_question') return;
    const qMsg = msg;
    if (qMsg.status !== 'pending') return;
    if (!qMsg.questionId) {
      this.updateMessage<ToolQuestionMessage>(id, { status: 'answered', answers });
      this.transitionRun({ type: 'approvalResolved' });
    }
    if (qMsg.questionId) {
      this.bus.emit({
        kind:       'toolQuestionAnswered',
        threadId:   this.thread.value.id,
        messageId:  id,
        questionId: qMsg.questionId,
        answers:    answers.map(a => ({ question: a.question, selected: [...a.selected] })),
      });
    }
  }

  // ─── Attachments ────────────────────────────────────────────────
  stageAttachment(a: Attachment): void {
    this.staged.value = [...this.staged.value, a];
  }

  unstageAttachment(id: AttachmentId): void {
    this.staged.value = this.staged.value.filter(a => a.id !== id);
  }

  clearStagedAttachments(): void {
    this.staged.value = [];
  }

  // ─── Voice ──────────────────────────────────────────────────────
  /** Drive this tab's voice session (hands-free toggle, hold-to-talk). */
  voiceCommand(command: VoiceCommand): void {
    this.bus.emit({ kind: 'voiceCommand', threadId: this.thread.value.id, command });
  }

  /** Speak text aloud through this tab's voice session. */
  requestSpeak(text: string, voiceTurnId?: string): void {
    this.bus.emit({ kind: 'speakRequested', threadId: this.thread.value.id, text, voiceTurnId });
  }

  setVoice(v: VoiceState): void {
    this.voice.value = v;
    if (v.phase === 'recording') this.bus.emit({ kind: 'voiceStarted', threadId: this.thread.value.id });
    if (v.phase === 'playing') this.bus.emit({ kind: 'ttsStarted', threadId: this.thread.value.id, messageId: v.refId });
  }

  stopVoice(commit = true): void {
    this.voice.value = voiceIdle();
    this.bus.emit({ kind: 'voiceStopped', threadId: this.thread.value.id, committed: commit });
  }

  stopTTS(messageId?: MessageId): void {
    const v = this.voice.value;
    if (v.phase === 'playing') {
      this.voice.value = voiceIdle();
      this.bus.emit({ kind: 'ttsStopped', threadId: this.thread.value.id, messageId: messageId ?? v.refId });
    }
  }

  // ─── Artifacts ──────────────────────────────────────────────────
  openArtifact(kind: ArtifactKind, partial: Partial<Artifact> = {}): ArtifactId {
    // Reuse an existing artifact of the same kind + name if one exists.
    const existing = this.artifacts.value.list.find(
      a => a.kind === kind && (!partial.name || a.name === partial.name),
    );
    if (existing) {
      this.artifacts.value = { list: this.artifacts.value.list, activeId: existing.id };
      return existing.id;
    }
    const artifact: Artifact = {
      id:        newArtifactId(),
      kind,
      name:      partial.name ?? defaultArtifactName(kind),
      status:    partial.status ?? 'working',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      payload:   partial.payload,
    };
    this.artifacts.value = {
      list:     [...this.artifacts.value.list, artifact],
      activeId: artifact.id,
    };
    this.bus.emit({ kind: 'artifactOpened', threadId: this.thread.value.id, artifactId: artifact.id });
    return artifact.id;
  }

  switchArtifact(id: ArtifactId): void {
    if (!this.artifacts.value.list.some(a => a.id === id)) return;
    this.artifacts.value = { ...this.artifacts.value, activeId: id };
  }

  closeArtifact(id: ArtifactId): void {
    const list = this.artifacts.value.list.filter(a => a.id !== id);
    const activeId = this.artifacts.value.activeId === id
      ? (list[0]?.id ?? null)
      : this.artifacts.value.activeId;
    this.artifacts.value = { list, activeId };
    this.bus.emit({ kind: 'artifactClosed', threadId: this.thread.value.id, artifactId: id });
  }

  updateArtifact(id: ArtifactId, patch: Partial<Artifact>): void {
    const list = this.artifacts.value.list.map(a =>
      a.id === id ? { ...a, ...patch, updatedAt: Date.now() } : a,
    );
    this.artifacts.value = { ...this.artifacts.value, list };
  }

  /** Reconcile a DB-backed artifact without emitting open/close intents back to main. */
  syncArtifact(artifact: Artifact, focus = false): void {
    const existing = this.artifacts.value.list.some(item => item.id === artifact.id);
    const list = existing
      ? this.artifacts.value.list.map(item => item.id === artifact.id ? artifact : item)
      : [...this.artifacts.value.list, artifact];
    this.artifacts.value = {
      list,
      activeId: focus || !existing ? artifact.id : this.artifacts.value.activeId,
    };
  }

  /** Replace only DB-backed tabs; transient workflow/patch tabs are untouched. */
  syncPersistentArtifacts(artifacts: Artifact[]): void {
    const transient = this.artifacts.value.list.filter(item => !item.persistent);
    const list = [...transient, ...artifacts];
    const activeId = list.some(item => item.id === this.artifacts.value.activeId)
      ? this.artifacts.value.activeId
      : (artifacts[0]?.id ?? transient[0]?.id ?? null);
    this.artifacts.value = { list, activeId };
  }

  /** Remove a DB-backed tab after a main-process close/delete push, without another close IPC. */
  removeSyncedArtifact(id: ArtifactId): void {
    const list = this.artifacts.value.list.filter(item => item.id !== id);
    const activeId = this.artifacts.value.activeId === id
      ? (list[0]?.id ?? null)
      : this.artifacts.value.activeId;
    this.artifacts.value = { list, activeId };
  }

  // ─── Modals & sidebar ───────────────────────────────────────────
  openModal(which: ModalState['which']): void {
    this.modals.value = { which };
  }

  closeModal(): void {
    this.modals.value = { which: null };
  }

  toggleHistory(): void {
    this.sidebar.value = { ...this.sidebar.value, historyOpen: !this.sidebar.value.historyOpen };
  }

  // ─── Model ──────────────────────────────────────────────────────
  switchModel(model: ModelDescriptor): void {
    this.model.value = model;
    this.bus.emit({ kind: 'modelSwitched', threadId: this.thread.value.id, modelId: model.id });
  }

  selectForChat(model: ModelDescriptor, providerId: string | null, agentId: string | null = null): void {
    this.thread.value = { ...this.thread.value, providerId, agentId, updatedAt: Date.now() };
    this.switchModel(model);
    this.persist();
  }

  // ─── Title ──────────────────────────────────────────────────────
  renameThread(title: string): void {
    this.thread.value = { ...this.thread.value, title, updatedAt: Date.now() };
    this.bus.emit({ kind: 'titleChanged', threadId: this.thread.value.id, title });
    this.persist();
  }

  // ─── Popover (slash / mention) ──────────────────────────────────
  showPopover(mode: 'slash' | 'mention', query: string, items: readonly (SlashCommand | MentionTarget)[]): void {
    this.popover.value = { open: true, mode, items, selected: 0, query };
  }

  movePopoverSelection(delta: 1 | -1): void {
    const p = this.popover.value;
    if (!p.open) return;
    const next = Math.max(0, Math.min(p.items.length - 1, p.selected + delta));
    this.popover.value = { ...p, selected: next };
  }

  hidePopover(): void {
    this.popover.value = popoverClosed();
  }

  // ─── Connection ─────────────────────────────────────────────────
  /** Replace the usage snapshot. The adapter calls this when persona state changes. */
  setUsage(u: Partial<TokenUsage>): void {
    this.usage.value = { ...this.usage.value, ...u };
  }

  setConnection(state: ConnectionState): void {
    if (this.connection.value === state) return;
    this.connection.value = state;
    this.bus.emit({ kind: 'connectionChanged', threadId: this.thread.value.id, state });
  }

  // ─── Run-state transitions (the ONLY way runState changes) ──────
  transitionRun(ev: RunEvent): void {
    const from = this.runState.value;
    const to = nextRunState(from, ev);
    if (to === from) return;
    this.runState.value = to;
    this.bus.emit({ kind: 'runStateChanged', threadId: this.thread.value.id, from, to });
    if (!isRunning(to) && this.queue.value.length > 0 && to.phase === 'idle') {
      // Drain the queue when idle.
      queueMicrotask(() => this.drainQueueIfIdle());
    }
  }

  /** Restore renderer-local running UI after a live thread moves to another window. */
  restoreActiveRun(): void {
    if (this.isRunning.value) return;
    const lastMessage = this.thread.value.messages.at(-1);
    this.transitionRun({ type: 'stream', messageId: lastMessage?.id ?? newMessageId() });
  }

  // ─── Serialization / hydration ──────────────────────────────────
  serialize(): ThreadState {
    const thread = this.thread.value;
    const state: ThreadState = {
      thread:           thread.remote ? { ...thread, messages: thread.messages.filter(message => message.kind !== 'streaming') } : thread,
      runState:         this.runState.value,
      queue:            [...this.queue.value],
      staged:           [...this.staged.value],
      voice:            this.voice.value,
      artifacts:        [...this.artifacts.value.list],
      activeArtifactId: this.artifacts.value.activeId,
      popover:          popoverClosed(),   // popovers don't persist
      modals:           { which: null },   // modals don't persist
      sidebar:          this.sidebar.value,
      connection:       this.connection.value,
      model:            this.model.value,
      heartbeat:        this.heartbeat.value,
      ...(this.partialHistory ? { partialHistory: true } : {}),
    };
    this.bus.emit({ kind: 'threadSerialized', threadId: this.thread.value.id });
    return state;
  }

  /**
   * Fill in canonical history (e.g. the full DB thread) behind a tail-only cached copy.
   * Messages already here win, since they may be newer or edited; messages the canonical
   * list does not have yet stay after it. Nothing else in the chat changes.
   */
  mergeCanonicalHistory(canonical: readonly Message[]): void {
    const current = this.thread.value.messages;
    const byId = new Map(current.map(message => [message.id, message]));
    const canonicalIds = new Set(canonical.map(message => message.id));
    const merged = [...canonical.map(message => byId.get(message.id) ?? message), ...current.filter(message => !canonicalIds.has(message.id))];
    // The full history is now known, so later saves are complete snapshots again.
    this.partialHistory = false;
    if (merged.length === current.length) return;
    this.thread.value = { ...this.thread.value, messages: merged };
  }

  hydrate(state: ThreadState): void {
    // The backend thread belongs to this tab's persona, not the stored blob.
    // DB-restored blobs often lack it; dropping it left per-chat features
    // (heartbeat, sub-agent cards) unable to find their backend thread.
    const backendThreadId = this.thread.value.backendThreadId ?? state.thread.backendThreadId;
    const bounded = new MessageWindow().trim(state.thread.messages);
    const restored = bounded.length === state.thread.messages.length ? state.thread : { ...state.thread, messages: bounded };
    this.thread.value = backendThreadId ? { ...restored, backendThreadId } : restored;
    // Never rehydrate a non-idle runState across a process restart.
    // The backend (ci.graphRunning via PersonaAdapter.syncRunState) is the
    // authoritative source for whether work is in flight; if we restored
    // `thinking`/`streaming`/`tool` from localStorage the composer would
    // show a stop button forever when the backend isn't actually running.
    this.runState.value = runIdle();
    this.queue.value = [...state.queue];
    this.staged.value = [...state.staged];
    this.voice.value = state.voice;
    this.artifacts.value = this.restoreArtifacts(state);
    this.popover.value = popoverClosed();
    this.modals.value = { which: null };
    this.sidebar.value = state.sidebar;
    this.connection.value = state.connection;
    this.model.value = state.model;
    this.partialHistory = state.partialHistory === true;
    this.heartbeat.value = normalizeChatHeartbeatConfig(state.heartbeat ?? defaultChatHeartbeatConfig());
    this.bus.emit({ kind: 'threadHydrated', threadId: state.thread.id });
  }

  private restoreArtifacts(state: ThreadState): { list: Artifact[]; activeId: ArtifactId | null } {
    // Older builds persisted the promoted copy alongside the transcript message.
    const promotedIds = new Set(state.thread.messages.flatMap(message =>
      message.kind === 'html' && message.artifactId ? [message.artifactId] : [],
    ));
    const list = state.artifacts.filter(artifact =>
      artifact.persistent || artifact.kind !== 'html' || !promotedIds.has(artifact.id),
    );
    const removedActive = state.activeArtifactId && promotedIds.has(state.activeArtifactId)
      && !list.some(artifact => artifact.id === state.activeArtifactId);
    return { list, activeId: removedActive ? null : state.activeArtifactId };
  }

  // ─── Helpers ────────────────────────────────────────────────────
  private persist(): void {
    if (!this.persister) return;
    try { this.persister.save(this.serialize()) } catch (e) { console.error('[ChatController] persist failed:', e) }
  }

  private autoTitleFromFirstUserMessage(text: string): void {
    if (this.thread.value.title && this.thread.value.title !== 'New chat') return;
    const first = text.replace(/\s+/g, ' ').trim().split(/[.!?\n]/)[0].trim();
    const MAX = 44;
    const title = first.length > MAX
      ? first.slice(0, first.lastIndexOf(' ', MAX) || MAX) + '…'
      : first || 'New chat';
    this.thread.value = { ...this.thread.value, title };
  }

  private fresh(): ThreadState {
    const thread: Thread = {
      id:        newThreadId(),
      title:     'New chat',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages:  [],
    };
    return {
      thread,
      runState:         runIdle(),
      queue:            [],
      staged:           [],
      voice:            voiceIdle(),
      artifacts:        [],
      activeArtifactId: null,
      popover:          popoverClosed(),
      modals:           { which: null },
      sidebar:          { historyOpen: false },
      connection:       'online',
      model:            DEFAULT_MODEL,
      heartbeat:        defaultChatHeartbeatConfig(),
    };
  }
}

function defaultArtifactName(kind: ArtifactKind): string {
  switch (kind) {
  case 'workflow': return 'Workflow';
  case 'html': return 'HTML Artifact';
  case 'code': return 'Code';
  case 'markdown': return 'Markdown';
  }
}
