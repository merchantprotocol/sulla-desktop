// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
import { MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';
import type { UseCaseIntentMetadata } from '@pkg/shared/useCaseSuggestions';

import { EventBus, type ChatEvent, type Unsubscribe, type VoiceCommand } from './events';
import { nextRunState, type RunEvent } from './runStateMachine';
import { popoverClosed, defaultSlashCommands } from '../models/Command';
import { idle as runIdle, isRunning } from '../models/RunState';
import { emptyTokenUsage, type RemoteThreadBinding } from '../models/Thread';
import { CanonicalThreadReconciler } from '../models/CanonicalThreadReconciler';
import { LiveThreadEdits, type RecordedField } from '../models/LiveThreadEdits';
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
  QueuedMessage, QueuedDelivery,
  RunState,
  Thread, ThreadState, TokenUsage,
  VoiceState,
} from '../models';

import { type ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import { newHumanSendId, type HumanSendPath, type HumanSendReceipt, type HumanSendRoute } from '@pkg/shared/HumanSend';
import { MessageEqualityComparator } from '@pkg/shared/MessageEqualityComparator';
import { MessageTimestampPolicy } from '@pkg/shared/MessageTimestampPolicy';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';
import type { ResumeSnapshotTurn } from '@pkg/shared/ChatTurnResume';

// ─── Defaults ─────────────────────────────────────────────────────
const DEFAULT_MODEL: ModelDescriptor = {
  id: '', name: 'Connect an AI', tier: 'hosted', ctx: '',
};
const CACHE_TAIL_MESSAGES = 60;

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
   * Start empty under this existing thread id instead of minting a new one.
   * A tab restoring its thread from the database keeps its own identity, so
   * nothing it shows is ever saved under a second id.
   */
  threadId?:    ThreadId;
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
  /** Correlation fields for a message being handed to the backend. */
  sendId?: string;
  coalescedSendIds?: string[];
  route?: HumanSendRoute;
  path?: HumanSendPath;
  enqueuedAtMs?: number;
  queueId?: string;
  /** True when the human explicitly clicked Send now (▶) on a queued row. */
  explicitSendNow?: boolean;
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

/**
 * One explicit open of a chat artifact. `sequence` grows on every openArtifact call,
 * so a repeat open of the artifact that is already active is still observable
 * (activeId alone does not change then).
 */
export interface ArtifactOpenRequest {
  artifactId: ArtifactId;
  sequence:   number;
}

export interface ThreadPersister {
  save(state: ThreadState): void | Promise<void>;
  /** Save a bounded metadata/tail snapshot beside only explicitly dirty message ids. */
  saveDelta?(delta: ThreadSaveDelta, acknowledge: () => void): void | Promise<void>;
  /** Refresh the bounded local cache without triggering a database write. */
  refreshCache?(state: ThreadState): void;
  /** Silently clear outbox message ids that reconciled to durable DB state. */
  acknowledgeOutboxMessages?(id: ThreadId, messageIds: readonly string[]): void;
  /** Dispatch any coalesced save now (used when the renderer is being hidden or closed). */
  flushThread?(id: ThreadId): void | Promise<void>;
  load(id: ThreadId): ThreadState | null | Promise<ThreadState | null>;
  list(): ThreadState[] | Promise<ThreadState[]>;
  remove(id: ThreadId): void | Promise<void>;
}

export interface ThreadHistoryPage {
  hasMore: boolean;
  cursor: string | null;
}

export interface ThreadSaveDelta {
  /** Thread metadata with `thread.messages` empty. */
  state: ThreadState;
  /** Tail-only local cache state; it is never used to replace DB history. */
  cacheState: ThreadState;
  messages: readonly Message[];
  removedMessageIds: readonly string[];
}

interface ThreadDirtySnapshot {
  messages: Message[];
  removals: string[];
  messageRefs: Map<MessageId, Message>;
  removalVersions: Map<MessageId, number>;
}

/** Owns the unacknowledged message-id changes for one controller. */
export class ThreadDirtySet {
  private readonly messages = new Map<MessageId, Message>();
  private readonly removals = new Map<MessageId, number>();
  private removalGeneration = 0;

  markMessageDirty(message: Message): void {
    this.removals.delete(message.id);
    this.messages.set(message.id, message);
  }

  markMessageRemoved(id: MessageId): void {
    this.messages.delete(id);
    this.removals.set(id, ++this.removalGeneration);
  }

  discardMessage(id: MessageId): void { this.messages.delete(id); }

  discardMessages(ids: Iterable<string>): void {
    for (const id of ids) this.messages.delete(id as MessageId);
  }

  dirtyMessageIds(): MessageId[] { return [...this.messages.keys()]; }

  hasPendingChanges(): boolean { return this.messages.size > 0 || this.removals.size > 0; }

  clear(): void {
    this.messages.clear();
    this.removals.clear();
  }

  snapshot(): ThreadDirtySnapshot {
    const messageRefs = new Map(this.messages);
    const removalVersions = new Map(this.removals);
    return {
      messages: [...messageRefs.values()],
      removals: [...removalVersions.keys()].map(String),
      messageRefs,
      removalVersions,
    };
  }

  acknowledge(snapshot: ThreadDirtySnapshot): void {
    for (const [id, sent] of snapshot.messageRefs) if (this.messages.get(id) === sent) this.messages.delete(id);
    for (const [id, version] of snapshot.removalVersions) if (this.removals.get(id) === version) this.removals.delete(id);
  }
}

// ─── Controller ───────────────────────────────────────────────────
/** Work blocks that show which agent and model produced them. */
const STAMPED_KINDS: readonly Message['kind'][] = ['thinking', 'tool', 'patch', 'error'];

export class ChatController {
  // ─── Reactive state — THE SINGLE SOURCE OF TRUTH ───────────────
  readonly thread:     Ref<Thread>;
  readonly runState:   Ref<RunState>;
  readonly queue:      Ref<QueuedMessage[]>;
  readonly visibleQueue: ComputedRef<QueuedMessage[]>;
  readonly staged:     Ref<Attachment[]>;
  readonly voice:      Ref<VoiceState>;
  readonly artifacts:  Ref<{ list: Artifact[]; activeId: ArtifactId | null }>;
  /** The latest openArtifact call; changes on every call, even for the already-active artifact. */
  readonly artifactOpens: Ref<ArtifactOpenRequest | null>;
  readonly popover:    Ref<PopoverState>;
  readonly modals:     Ref<ModalState>;
  readonly sidebar:    Ref<SidebarState>;
  readonly connection: Ref<ConnectionState>;
  readonly model:      Ref<ModelDescriptor>;
  readonly usage:        Ref<TokenUsage>;
  readonly heartbeat:    Ref<ChatHeartbeatStatus | null>;
  readonly statusReport: Ref<string | null>;

  // Derived views — read-only computed helpers components can consume.
  readonly messages:       ComputedRef<Message[]>;
  readonly isRunning:      ComputedRef<boolean>;
  readonly hasQueue:       ComputedRef<boolean>;
  readonly activeArtifact: ComputedRef<Artifact | null>;
  readonly canSend:        ComputedRef<boolean>;
  /** Monotonically changes whenever a fresh local run or thread replaces the current run. */
  get runGeneration(): number { return this.runGenerationCounter; }
  /** Wall-clock time of the latest local composer send; used to bridge renderer/backend admission. */
  get lastLocalSendAt(): number { return this.lastLocalSendAtValue; }

  // Events
  private readonly bus = new EventBus<ChatEvent>();
  on = this.bus.on.bind(this.bus);

  private readonly persister?: ThreadPersister;
  /** Set while this chat holds only a tail-only browser-cache view of a longer DB thread. */
  private partialHistory = false;
  /** Message ids removed while the history was partial; an older stored copy must not bring them back. */
  private readonly removedBeforeMerge = new Set<MessageId>();
  /** Per-thread deltas stay dirty until the persister receives a successful DB acknowledgement. */
  private readonly dirtySet = new ThreadDirtySet();
  private readonly timestamps = new MessageTimestampPolicy();
  private readonly comparator = new MessageEqualityComparator();
  private readonly reconciler = new CanonicalThreadReconciler(undefined, this.timestamps, this.comparator);
  private persistenceTimer: ReturnType<typeof setTimeout> | undefined;
  private isLoadingOlder = false;
  private historyCursor: string | null = null;
  private historyHasMore = false;
  private pendingEmptyTerminalCursor = false;
  /** Boundary of the first DB page, restored when scrolling down releases older pages. */
  private firstHistoryPage: ThreadHistoryPage | null = null;
  private readonly historyPage = ref<ThreadHistoryPage>({ hasMore: false, cursor: null });
  private readonly onPageHide = (): void => { this.flushPersistence(); };
  private readonly onBeforeUnload = (): void => { this.flushPersistence(); };
  private readonly onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') this.flushPersistence();
    else this.requestResumeSnapshot();
  };
  private readonly onOnline = (): void => { this.requestResumeSnapshot(); };
  /** What this chat deliberately set while the thread's stored copy is still unknown. */
  private readonly liveEdits = new LiveThreadEdits();
  private readonly channelId:  string;
  private readonly tabId?:     string;
  private sendHandler?:        SendHandler;
  private injectHandler?:      InjectHandler;
  private stopHandler?:        (sendIds: string[]) => void;
  private cancelSendHandler?:  (sendIds: string[]) => void | Promise<unknown>;
  private continueHandler?:    () => void;
  private resumeSnapshotRequester?: (threadId: string) => Promise<ResumeSnapshotTurn[]>;
  private resumeSnapshotPending = false;
  private resumeSnapshotGeneration = 0;
  private resumeSnapshotTimer?: ReturnType<typeof setTimeout>;
  private resumeSnapshotRefreshTimer?: ReturnType<typeof setTimeout>;
  private reconcileIdleHandler?: () => void;
  private queuedSendDispatch: Promise<void> | null = null;
  private readonly dispatchingQueuedIds = new Set<string>();
  /** Local tombstones prevent a racing snapshot from resurrecting retired resume ids. */
  private readonly retiredResumeSendIds = new Set<string>();
  private runGenerationCounter = 0;
  private lastLocalSendAtValue = 0;

  // Internal timers (voice interim, thinking tick, etc.) — kept as refs
  // on the instance so dispose() can clear them.
  private timers = new Set<ReturnType<typeof setInterval>>();
  private artifactOpenSequence = 0;

  constructor(opts: ChatControllerOptions = {}) {
    this.persister = opts.persister;
    this.channelId = opts.channelId ?? 'sulla-desktop';
    this.tabId = opts.tabId;
    this.sendHandler = opts.sendHandler;

    const initial: ThreadState = opts.hydrateFrom ?? this.fresh(opts.threadId);

    const mergedInitialMessages = this.mergeMessagesByProducerKey(initial.thread.messages, initial.thread.messages);
    // Database pages and cached tails are already bounded; trimming here would
    // sever the first page from its keyset cursor before paging is initialized.
    const initialMessages = mergedInitialMessages;
    this.thread = ref(initialMessages.length === initial.thread.messages.length
      ? initial.thread
      : { ...initial.thread, messages: initialMessages });
    // Never resurrect a non-idle runState from a persisted snapshot (process
    // restart left it stuck on 'thinking' etc.). The backend drives
    // runState live; an idle start is always correct.
    this.runState = ref(runIdle());
    this.queue = ref(this.restoreQueuedMessages(initial.queue));
    this.staged = ref([...initial.staged]);
    this.voice = ref(initial.voice);
    this.artifacts = ref(this.restoreArtifacts(initial));
    this.artifactOpens = ref(null);
    this.popover = ref(initial.popover);
    this.modals = ref(initial.modals);
    this.sidebar = ref(initial.sidebar);
    this.connection = ref(initial.connection);
    this.model = ref(initial.model);
    this.partialHistory = initial.partialHistory === true;
    // Opened empty under an existing id: its stored settings are unknown until restored.
    if (opts.threadId && !opts.hydrateFrom) this.liveEdits.begin();
    this.usage = ref(emptyTokenUsage());
    this.heartbeat = ref(null);
    this.statusReport = ref(initial.thread.statusReport ?? null);

    this.messages = computed(() => this.thread.value.messages.filter(message => message.superseded !== true));
    this.isRunning = computed(() => isRunning(this.runState.value));
    this.hasQueue = computed(() => this.queue.value.length > 0);
    // Idle sends are already shown as the optimistic bubble; only Send now rows stay visible while in flight.
    this.visibleQueue = computed(() => this.queue.value.filter(message => message.deliveryStatus === 'pending'
      || (message.deliveryStatus === 'delivering' && message.route === 'steer')
      || (message.deliveryStatus === 'accepted_unconfirmed' && isRunning(this.runState.value))
      || (message.deliveryStatus === 'delivered' && isRunning(this.runState.value))));
    this.activeArtifact = computed(() => {
      const id = this.artifacts.value.activeId;
      return id ? (this.artifacts.value.list.find(a => a.id === id) ?? null) : null;
    });
    this.canSend = computed(() => true);  // Always allowed; queued when running.

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.onPageHide);
      window.addEventListener('beforeunload', this.onBeforeUnload);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibilityChange);
      window.addEventListener('online', this.onOnline);
    }

    if (opts.hydrateFrom) this.bus.emit({ kind: 'threadHydrated', threadId: this.thread.value.id });
  }

  /**
   * Reset this controller to a fresh thread in place. Used for /clear,
   * /new, and the context menu's New Chat action. All controller-owned
   * state is wiped; adapters/services should observe the reset via
   * existing watchers or be notified separately.
   */
  newChat(): void {
    this.runGenerationCounter++;
    // saveDelta writes its durable outbox synchronously before this reset clears
    // the in-memory dirty set. The old thread's outbox is intentionally retained.
    this.flushPersistence();
    this.dirtySet.clear();
    const blank = this.fresh();
    this.olderPagesLoaded = 0;
    this.partialHistory = false;
    this.firstHistoryPage = null;
    this.setHistoryPage({ hasMore: false, cursor: null });
    this.removedBeforeMerge.clear();
    this.liveEdits.end();
    this.thread.value = blank.thread;
    this.runState.value = blank.runState;
    this.queue.value = [];
    this.staged.value = [];
    this.voice.value = blank.voice;
    this.artifacts.value = { list: [], activeId: null };
    this.popover.value = blank.popover;
    this.modals.value = blank.modals;
    this.heartbeat.value = null;
    this.statusReport.value = null;
    this.bus.emit({ kind: 'threadHydrated', threadId: this.thread.value.id });
  }

  // ─── Lifecycle ──────────────────────────────────────────────────
  dispose(): void {
    this.flushPersistence();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.onPageHide);
      window.removeEventListener('beforeunload', this.onBeforeUnload);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibilityChange);
      window.removeEventListener('online', this.onOnline);
    }
    if (this.resumeSnapshotTimer) clearTimeout(this.resumeSnapshotTimer);
    if (this.resumeSnapshotRefreshTimer) clearTimeout(this.resumeSnapshotRefreshTimer);
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
    this.bus.clear();
  }

  // ─── Send / queue ────────────────────────────────────────────────
  readonly remoteDiscoveries = ref<import('../models/Thread').RemoteDiscoveredThread[]>([]);
  /** A remote/mobile-driven run of this thread is live on its bound device. RemoteChatSession owns it; runState stays local. */
  readonly remoteRunning = ref(false);
  openRemoteDiscovery?: (threadId: string) => void;
  remoteDraftSelected = false;
  remoteStop?: () => void;
  /** Set by RemoteChatSession: send a remote message that is still unsent or failed (by its id). */
  remoteResend?: (id: MessageId) => void;

  send(text: string, attachments: Attachment[] = [], opts: SendOptions = {}): void {
    // Voice, queue, and other non-composer entry points must not reach the local graph.
    if (this.remoteDraftSelected || this.thread.value.remote) return;
    const running = isRunning(this.runState.value);
    const hasEarlierQueuedSend = this.queue.value.some(message =>
      message.deliveryStatus === 'pending'
        || message.deliveryStatus === 'delivering'
        || message.deliveryStatus === 'accepted_unconfirmed');
    if (running || hasEarlierQueuedSend) {
      this.queueMessage(text, attachments, { ...opts, route: 'new_turn' });
      if (!running) this.drainQueueIfIdle();
      return;
    }
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    // Invalidate in-flight reconciliation before local sends or delegated handlers begin.
    this.runGenerationCounter++;
    this.lastLocalSendAtValue = Date.now();

    this.setStatusReport(null);

    // Delegation mode — the backend owns message creation & runState.
    // Clear local staging so the composer resets; everything else flows
    // back in through the adapter's sync.
    if (this.sendHandler) {
      this.writeStaged([]);
      this.autoTitleFromFirstUserMessage(trimmed);
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('sulla:send-hop-controller', { detail: performance.now() }));
      // Save the accepted title and cleared staging; otherwise a cached "New chat" wins at restart.
      this.persist();
      const sendOptions: SendOptions = {
        ...opts,
        sendId: opts.sendId ?? newHumanSendId(),
        route: 'idle',
        path: 'sent_fresh',
        enqueuedAtMs: opts.enqueuedAtMs ?? Date.now(),
      };
      const queued = this.queueMessage(trimmed || '(attached)', attachments, sendOptions);
      if (queued) this.updateQueuedMessage(queued.id, { deliveryStatus: 'delivering' });
      void Promise.resolve(this.sendHandler(trimmed || '(attached)', attachments, {
        ...sendOptions,
        ...(queued ? { queueId: String(queued.id) } : {}),
      })).catch(() => {
        if (queued) this.updateQueuedMessage(queued.id, { deliveryStatus: 'pending' });
      });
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
    this.writeStaged([]);  // clear staging after send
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

  /** Registers the transport pull and immediately asks for this thread's durable restart rows. */
  setResumeSnapshotRequester(requester: ((threadId: string) => Promise<ResumeSnapshotTurn[]>) | undefined): void {
    this.resumeSnapshotRequester = requester;
    if (!requester) {
      this.resumeSnapshotGeneration++;
      this.resumeSnapshotPending = false;
      if (this.resumeSnapshotTimer) clearTimeout(this.resumeSnapshotTimer);
      if (this.resumeSnapshotRefreshTimer) clearTimeout(this.resumeSnapshotRefreshTimer);
      this.resumeSnapshotTimer = undefined;
      this.resumeSnapshotRefreshTimer = undefined;
      return;
    }
    this.scheduleResumeSnapshotRefresh();
    this.requestResumeSnapshot();
  }

  requestResumeSnapshot(holdQueue = true): void {
    const requester = this.resumeSnapshotRequester;
    if (!requester) return;
    const threadId = this.thread.value.backendThreadId ?? this.thread.value.id;
    if (!threadId) return;
    const generation = ++this.resumeSnapshotGeneration;
    if (holdQueue) {
      this.resumeSnapshotPending = true;
      if (this.resumeSnapshotTimer) clearTimeout(this.resumeSnapshotTimer);
      this.resumeSnapshotTimer = setTimeout(() => {
        if (this.resumeSnapshotGeneration !== generation) return;
        this.resumeSnapshotGeneration++;
        this.resumeSnapshotPending = false;
        this.drainQueueIfIdle();
      }, 10_000);
    }
    void requester(threadId).then(turns => {
      if (this.resumeSnapshotGeneration !== generation) return;
      this.mergeResumeSnapshot(turns);
      if (!holdQueue) this.drainQueueIfIdle();
    }).catch(error => {
      console.warn('[ChatController] resume snapshot request failed:', error);
    }).finally(() => {
      if (!holdQueue) return;
      if (this.resumeSnapshotGeneration !== generation) return;
      if (this.resumeSnapshotTimer) clearTimeout(this.resumeSnapshotTimer);
      this.resumeSnapshotTimer = undefined;
      this.resumeSnapshotPending = false;
      this.drainQueueIfIdle();
    });
  }

  /** Pull periodically without blocking normal sends for a lease that expires later. */
  private scheduleResumeSnapshotRefresh(): void {
    if (!this.resumeSnapshotRequester || this.resumeSnapshotRefreshTimer) return;
    const timer = setTimeout(() => {
      this.resumeSnapshotRefreshTimer = undefined;
      if (!this.resumeSnapshotPending) this.requestResumeSnapshot(false);
      this.scheduleResumeSnapshotRefresh();
    }, 30_000);
    timer.unref?.();
    this.resumeSnapshotRefreshTimer = timer;
  }

  private mergeResumeSnapshot(turns: readonly ResumeSnapshotTurn[]): void {
    const bySendId = new Map(this.queue.value.map(message => [message.sendId, message]));
    const resumed: QueuedMessage[] = [];
    for (const turn of [...turns].sort((a, b) => a.acceptSeq - b.acceptSeq)) {
      if (!turn || typeof turn.sendId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(turn.sendId)) continue;
      if (this.retiredResumeSendIds.has(turn.sendId)) continue;
      const existing = bySendId.get(turn.sendId);
      if (existing) {
        const restored: QueuedMessage = {
          ...existing,
          resumeAcceptSeq: turn.acceptSeq,
          resumedAfterRestart: true,
          requiresResumeConfirmation: turn.stale,
          resumeFailed: turn.status === 'failed',
          ...(turn.status === 'failed' ? { deliveryError: turn.lastError ?? 'resume_attempt_limit' } : {}),
          deliveryStatus: existing.deliveryStatus === 'delivering' ? 'pending' : existing.deliveryStatus,
        };
        bySendId.set(turn.sendId, restored);
        resumed.push(restored);
        continue;
      }
      const metadata = turn.metadata && typeof turn.metadata === 'object' ? turn.metadata as Record<string, unknown> : {};
      const attachments = Array.isArray(metadata.attachments) ? metadata.attachments as Attachment[] : [];
      const enqueuedAtMs = Date.parse(turn.createdAt);
      const item: QueuedMessage = {
        id: newQueuedId(),
        text: turn.message,
        attachments,
        queuedAt: Number.isFinite(enqueuedAtMs) ? enqueuedAtMs : Date.now(),
        sendId: turn.sendId,
        route: 'new_turn',
        deliveryStatus: 'pending',
        enqueuedAtMs: Number.isFinite(enqueuedAtMs) ? enqueuedAtMs : Date.now(),
        ...(turn.inputSource === 'voice' ? { inputSource: 'voice' as const } : {}),
        resumeAcceptSeq: turn.acceptSeq,
        resumedAfterRestart: true,
        requiresResumeConfirmation: turn.stale,
        resumeFailed: turn.status === 'failed',
        ...(turn.status === 'failed' ? { deliveryError: turn.lastError ?? 'resume_attempt_limit' } : {}),
      };
      bySendId.set(turn.sendId, item);
      resumed.push(item);
    }
    if (!resumed.length) return;
    const resumedIds = new Set(resumed.map(message => message.sendId));
    const remaining = [...bySendId.values()].filter(message => !resumedIds.has(message.sendId));
    this.writeQueue([...resumed, ...remaining]);
    this.persist();
  }

  canInjectQueuedMessage(id: QueuedId): boolean {
    const queued = this.queue.value.find(message => message.id === id);
    if (!queued || queued.deliveryStatus !== 'pending') return false;
    return this.injectBlockedReason(id) === null;
  }

  /** Why "Send now" can't run for this row right now, in words for the button tooltip; null when it can. */
  injectBlockedReason(id: QueuedId): string | null {
    const queued = this.queue.value.find(message => message.id === id);
    if (!queued) return 'This message is no longer queued';
    if (queued.deliveryStatus === 'delivering') return 'Already sending';
    if (queued.deliveryStatus === 'delivered') return 'Already delivered';
    if (!isRunning(this.runState.value)) return null;
    if (queued.attachments.length > 0) return 'Messages with attachments can\'t be sent mid-run; it sends when the current run ends';
    if (queued.agentId || queued.useCaseIntent) return 'Messages for another agent can\'t be sent mid-run; it sends when the current run ends';
    if (queued.inputSource === 'voice') return 'Voice messages can\'t be sent mid-run; it sends when the current run ends';
    return null;
  }

  /** What the queue row shows: waiting, sending, delivered to a running agent, or why it couldn't send. */
  queuedDelivery(id: QueuedId): QueuedDelivery {
    const queued = this.queue.value.find(message => message.id === id);
    if (!queued) return { kind: 'waiting', label: 'Waiting' };
    if (queued.deliveryStatus === 'delivering') return { kind: 'sending', label: 'Sending…' };
    if (queued.deliveryStatus === 'accepted_unconfirmed') return { kind: 'delivered', label: 'Accepted · waiting for turn end' };
    if (queued.deliveryStatus === 'delivered') return { kind: 'delivered', label: 'Delivered — the agent reads it at its next step' };
    if (queued.deliveryError) return { kind: 'failed', label: `Couldn't send: ${ queued.deliveryError }` };
    if (queued.cancelledByStop) return { kind: 'paused', label: 'Paused' };
    return { kind: 'waiting', label: 'Waiting' };
  }

  queueMessage(text: string, attachments: Attachment[] = [], opts: SendOptions = {}): QueuedMessage | undefined {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return undefined;
    const queuedAt = Date.now();
    const q: QueuedMessage = {
      id:          newQueuedId(),
      sendId:      opts.sendId ?? newHumanSendId(),
      ...(opts.coalescedSendIds?.length ? { coalescedSendIds: [...opts.coalescedSendIds] } : {}),
      route:       opts.route ?? 'new_turn',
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
    this.writeQueue([...this.queue.value, q]);
    const submitted = new Set(attachments.map(attachment => attachment.id));
    this.writeStaged(this.staged.value.filter(attachment => !submitted.has(attachment.id)));
    this.persist();
    return q;
  }

  async injectQueuedMessage(id: QueuedId): Promise<void> {
    const q = this.queue.value.find(m => m.id === id);
    if (!q || !this.canInjectQueuedMessage(id)) return;
    if (this.dispatchingQueuedIds.has(String(id))) return;
    if (q.resumeFailed || q.cancelledByStop) {
      const retiredIds = [q.sendId, ...(q.coalescedSendIds ?? [])];
      retiredIds.forEach(sendId => this.retiredResumeSendIds.add(sendId));
      try {
        if (!this.cancelSendHandler) throw new Error('The previous durable send cannot be retired right now.');
        const cancelled = await this.cancelSendHandler(retiredIds);
        if (cancelled === false) throw new Error('The previous durable send could not be cancelled.');
      } catch (error) {
        retiredIds.forEach(sendId => this.retiredResumeSendIds.delete(sendId));
        this.updateQueuedMessage(id, { deliveryError: this.shortSendError(error) });
        return;
      }
    }
    if (q.resumeFailed) {
      this.updateQueuedMessage(id, {
        sendId: newHumanSendId(),
        enqueuedAtMs: Date.now(), queuedAt: Date.now(), cancelledByStop: false,
        deliveryError: undefined, resumeFailed: false, resumedAfterRestart: false,
        requiresResumeConfirmation: false, resumeAcceptSeq: undefined,
      });
    } else if (q.cancelledByStop) {
      // A retry after stop or rejection needs a new sendId: the backend already holds the old id as cancelled or rejected.
      this.updateQueuedMessage(id, {
        sendId: newHumanSendId(),
        ...(q.coalescedSendIds?.length ? { coalescedSendIds: q.coalescedSendIds.map(() => newHumanSendId()) } : {}),
        enqueuedAtMs: Date.now(), queuedAt: Date.now(), cancelledByStop: false, deliveryError: undefined,
        resumedAfterRestart: false, resumeFailed: false, requiresResumeConfirmation: false, resumeAcceptSeq: undefined,
      });
    } else if (q.deliveryError) {
      // A thrown send failure never got a rejection receipt; reuse sendId so the optimistic bubble and backend dedupe stay aligned.
      this.updateQueuedMessage(id, { deliveryError: undefined });
    }

    // If the graph is running AND an adapter has registered an inject
    // handler, route through it — the message is appended to the agent's
    // state.messages mid-run and picked up on the next iteration without
    // interrupting the current turn. Otherwise fall back to a normal
    // send (which starts a fresh run if the graph is idle, or — if
    // something raced into running between the click and here — steers live
    // or re-queues cleanly). Both paths serialize through enqueueQueuedDispatch.
    const running = isRunning(this.runState.value);
    if (!this.remoteDraftSelected && !this.thread.value.remote && this.injectHandler && running) {
      this.autoTitleFromFirstUserMessage(q.text);
      this.updateQueuedMessage(id, { deliveryStatus: 'delivering', route: 'steer' });
      this.enqueueQueuedDispatch(id, true);
      return;
    }
    this.updateQueuedMessage(id, { deliveryStatus: 'delivering', route: running ? 'steer' : 'idle' });
    this.enqueueQueuedDispatch(id, true);
  }

  removeQueuedMessage(id: QueuedId): void {
    const removed = this.queue.value.find(message => message.id === id);
    if (!removed || removed.deliveryStatus === 'delivered') return;
    if (removed.deliveryStatus === 'delivering' || removed.deliveryStatus === 'accepted_unconfirmed' || removed.resumedAfterRestart) this.cancelSendHandler?.([removed.sendId, ...(removed.coalescedSendIds ?? [])]);
    this.writeQueue(this.queue.value.filter(m => m.id !== id));
    this.persist();
  }

  moveQueuedMessage(id: QueuedId, direction: 'up' | 'down'): void {
    const arr = [...this.queue.value];
    const i = arr.findIndex(m => m.id === id);
    if (i < 0 || arr[i].deliveryStatus === 'delivered') return;
    const j = direction === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= arr.length || arr[j].deliveryStatus === 'delivered') return;
    [arr[i], arr[j]] = [arr[j], arr[i]];
    this.writeQueue(arr);
    this.persist();
  }

  clearQueue(): void {
    const inFlight = this.queue.value.filter(message => message.deliveryStatus === 'delivering' || message.deliveryStatus === 'accepted_unconfirmed' || message.resumedAfterRestart)
      .flatMap(message => [message.sendId, ...(message.coalescedSendIds ?? [])]);
    if (inFlight.length) this.cancelSendHandler?.(inFlight);
    this.writeQueue(this.queue.value.filter(message => message.deliveryStatus === 'delivered'));
    this.persist();
  }

  /** Drains the first queued message if no run is active. */
  drainQueueIfIdle(): void {
    if (this.resumeSnapshotPending) return;
    if (isRunning(this.runState.value)) return;
    // An earlier send already left the queue and is awaiting its durable
    // receipt or turn-end proof. Keep later composer sends behind it.
    if (this.queue.value.some(message =>
      message.deliveryStatus === 'delivering' || message.deliveryStatus === 'accepted_unconfirmed')) return;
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
    const firstIndex = this.queue.value.findIndex(message => message.deliveryStatus === 'pending' && !message.cancelledByStop && !message.deliveryError && !message.requiresResumeConfirmation);
    const pendingResumeConfirmationIndex = this.queue.value.findIndex(message =>
      message.deliveryStatus === 'pending'
      && message.requiresResumeConfirmation
      && !message.cancelledByStop
      && !message.deliveryError,
    );
    // A later fresh composer send must not pass a recovered turn that the user
    // still needs to confirm. The stale row remains the ordering owner until it
    // is explicitly sent, removed, or rejected.
    if (pendingResumeConfirmationIndex >= 0 && (firstIndex < 0 || pendingResumeConfirmationIndex < firstIndex)) return;
    const first = firstIndex >= 0 ? this.queue.value[firstIndex] : undefined;
    if (!first) return;
    if (first.inputSource === 'voice' && first.attachments.length === 0) {
      const combined: string[] = [first.text];
      const coalescedSendIds = [...(first.coalescedSendIds ?? [])];
      const queue = [...this.queue.value];
      let index = firstIndex + 1;
      while (index < queue.length) {
        const next = queue[index];
        if (next.deliveryStatus !== 'pending' || next.cancelledByStop || next.deliveryError || next.inputSource !== 'voice' || next.attachments.length > 0) break;
        combined.push(next.text);
        coalescedSendIds.push(next.sendId, ...(next.coalescedSendIds ?? []));
        queue.splice(index, 1);
      }
      if (combined.length > 1) {
        queue[firstIndex] = { ...first, text: combined.join(' '), coalescedSendIds: [...new Set(coalescedSendIds.filter(sendId => sendId !== first.sendId))] };
        this.writeQueue(queue);
        this.persist();
      }
    }
    this.dispatchQueuedMessage(first.id);
  }

  // ─── Run control ────────────────────────────────────────────────
  stop(): void {
    if (this.thread.value.remote) {
      if (this.remoteStop) {
        // A trace observer must not interfere with the existing remote stop path.
        try { this.bus.emit({ kind: 'stopRequested', threadId: this.thread.value.id }) } catch { /* diagnostics cannot break Stop */ }
        this.remoteStop();
      }
      return;
    }
    if (this.remoteDraftSelected) return;
    // Observers snapshot live run metadata before queued sends are rewritten.
    try { this.bus.emit({ kind: 'stopRequested', threadId: this.thread.value.id }) } catch { /* diagnostics cannot break Stop */ }
    const inFlight = this.queue.value.filter(message =>
      message.deliveryStatus === 'delivering'
      || message.deliveryStatus === 'accepted_unconfirmed'
      || message.resumedAfterRestart);
    this.writeQueue(this.queue.value.map(message => ({
      ...message,
      ...(message.deliveryStatus === 'delivering' || message.deliveryStatus === 'accepted_unconfirmed' ? { deliveryStatus: 'pending' as const } : {}),
      cancelledByStop: true,
    })));
    this.persist();
    this.stopHandler?.([...new Set(inFlight.flatMap(message => [message.sendId, ...(message.coalescedSendIds ?? [])]))]);
    this.transitionRun({ type: 'stop' });
  }

  continueRun(): void {
    if (this.remoteDraftSelected || this.thread.value.remote) return;
    this.continueHandler?.();
    this.transitionRun({ type: 'continue' });
  }

  /** Adapter hook — set after construction so backend stop/continue flow through. */
  setRunHandlers(handlers: { onStop?: (sendIds: string[]) => void; onContinue?: () => void; onCancelSends?: (sendIds: string[]) => void | Promise<unknown>; onReconcileIdle?: () => void }): void {
    this.stopHandler = handlers.onStop;
    this.continueHandler = handlers.onContinue;
    this.cancelSendHandler = handlers.onCancelSends;
    this.reconcileIdleHandler = handlers.onReconcileIdle;
  }

  acknowledgeHumanSend(receipt: HumanSendReceipt): void {
    const queued = this.queue.value.find(message => message.sendId === receipt.sendId);
    if (!queued) return;
    if (receipt.status === 'accepted' && receipt.route === 'steer' && receipt.deliveredLive === false && isRunning(this.runState.value)) {
      // The run holds it but the agent hasn't read it yet; keep the row so the human sees it landed.
      this.updateQueuedMessage(queued.id, { deliveryStatus: 'delivered', deliveryError: undefined });
    } else if (receipt.status === 'accepted' && receipt.durable === false) {
      this.updateQueuedMessage(queued.id, { deliveryStatus: 'accepted_unconfirmed', deliveryError: undefined });
    } else if (receipt.status === 'accepted') {
      this.writeQueue(this.queue.value.filter(message => message.sendId !== receipt.sendId));
    } else if (receipt.status === 'deferred') {
      this.updateQueuedMessage(queued.id, { deliveryStatus: 'pending', cancelledByStop: false, deliveryError: undefined });
    } else if (receipt.status === 'rejected' && receipt.route === 'new_turn') {
      // The backend closes the rejected durable receipt. A user retry must
      // create a new sendId instead of trying to reopen that terminal row.
      this.updateQueuedMessage(queued.id, {
        deliveryStatus: 'pending', route: 'new_turn', cancelledByStop: true,
        deliveryError: 'the agent didn\'t accept it',
      });
    } else if (receipt.status === 'rejected') {
      this.updateQueuedMessage(queued.id, { deliveryStatus: 'pending', cancelledByStop: true, deliveryError: 'the agent didn\'t accept it' });
    } else {
      this.updateQueuedMessage(queued.id, { deliveryStatus: 'pending', cancelledByStop: true });
    }
    this.persist();
  }

  /** A renderer-level route check may discover a live run after this controller reported idle. */
  markHumanSendQueued(sendId: string): void {
    const queued = this.queue.value.find(message => message.sendId === sendId);
    if (!queued) return;
    this.updateQueuedMessage(queued.id, { deliveryStatus: 'pending', route: 'new_turn', cancelledByStop: false });
  }

  private updateQueuedMessage(id: QueuedId, patch: Partial<QueuedMessage>): void {
    this.writeQueue(this.queue.value.map(message => message.id === id ? { ...message, ...patch } : message));
    this.persist();
  }

  private enqueueQueuedDispatch(id: QueuedId, explicitSendNow = false): void {
    const key = String(id);
    if (this.dispatchingQueuedIds.has(key)) return;
    this.dispatchingQueuedIds.add(key);
    const run = (): Promise<void> => this.dispatchQueuedMessage(id, explicitSendNow).finally(() => {
      this.dispatchingQueuedIds.delete(key);
    });
    const next = this.queuedSendDispatch
      ? this.queuedSendDispatch.catch(() => undefined).then(run)
      : run();
    this.queuedSendDispatch = next;
    const clear = () => {
      if (this.queuedSendDispatch === next) this.queuedSendDispatch = null;
    };
    void next.then(clear, clear);
  }

  private async dispatchQueuedMessage(id: QueuedId, explicitSendNow = false): Promise<void> {
    const queued = this.queue.value.find(message => message.id === id);
    if (!queued || queued.cancelledByStop) return;
    if (queued.requiresResumeConfirmation && !explicitSendNow) return;
    const running = isRunning(this.runState.value);
    const route: HumanSendRoute = running ? 'steer' : 'idle';
    const options: SendOptions = {
      sendId: queued.sendId,
      ...(queued.coalescedSendIds?.length ? { coalescedSendIds: [...queued.coalescedSendIds] } : {}),
      route,
      path: route === 'steer' ? 'injected' : 'sent_fresh',
      enqueuedAtMs: queued.enqueuedAtMs,
      queueId: String(queued.id),
      ...(explicitSendNow ? { explicitSendNow: true } : {}),
      ...(queued.inputSource ? { inputSource: queued.inputSource } : {}),
      ...(queued.voiceTurnId ? { voiceTurnId: queued.voiceTurnId } : {}),
      ...(queued.voiceIdentity ? { voiceIdentity: queued.voiceIdentity } : {}),
      ...(queued.useCaseIntent ? { useCaseIntent: queued.useCaseIntent } : {}),
      ...(queued.agentId ? { agentId: queued.agentId } : {}),
    };
    if (running && (queued.attachments.length || queued.useCaseIntent || queued.agentId || queued.inputSource === 'voice')) {
      if (queued.deliveryStatus === 'delivering') this.updateQueuedMessage(id, { deliveryStatus: 'pending' });
      return;
    }
    this.updateQueuedMessage(id, { deliveryStatus: 'delivering', route, deliveryError: undefined });
    try {
      if (running && this.injectHandler && !queued.useCaseIntent && !queued.agentId) {
        this.autoTitleFromFirstUserMessage(queued.text);
        await this.injectHandler(queued.text, [...queued.attachments], options);
      } else if (this.sendHandler) {
        this.autoTitleFromFirstUserMessage(queued.text);
        await this.sendHandler(queued.text || '(attached)', [...queued.attachments], options);
      } else {
        this.updateQueuedMessage(id, { deliveryStatus: 'pending' });
      }
    } catch (error) {
      // Never swallow a failed send: the row says why and offers Retry.
      const latest = this.queue.value.find(message => message.id === id);
      if (latest && !latest.cancelledByStop) this.updateQueuedMessage(id, { deliveryStatus: 'pending', deliveryError: this.shortSendError(error) });
    }
  }

  /** One short line for the queue row; full details stay in the console. */
  private shortSendError(error: unknown): string {
    console.warn('[ChatController] queued send failed:', error);
    const text = (error instanceof Error ? error.message : typeof error === 'string' ? error : '').replace(/\s+/g, ' ').trim();
    if (!text) return 'the agent didn\'t accept it';
    return text.length > 80 ? `${ text.slice(0, 79) }…` : text;
  }

  // ─── Message CRUD ───────────────────────────────────────────────
  private olderPagesLoaded = 0;

  get hasMoreOlder(): boolean {
    return this.historyPage.value.hasMore;
  }

  setHistoryPage(page: ThreadHistoryPage): void {
    this.pendingEmptyTerminalCursor = false;
    this.historyCursor = page.cursor;
    this.historyHasMore = page.hasMore;
    this.historyPage.value = { ...page };
    this.partialHistory = page.hasMore;
    if (!page.hasMore) this.removedBeforeMerge.clear();
  }

  /** Keep a contiguous bounded suffix and re-anchor before it if its prefix was dropped. */
  private trimToWindow(messages: Message[]): Message[] {
    const trimmed = new MessageWindow().trim(messages);
    if (trimmed.length < messages.length) {
      const firstPage: ThreadHistoryPage = { hasMore: true, cursor: null };
      this.historyCursor = null;
      this.historyHasMore = true;
      this.pendingEmptyTerminalCursor = false;
      this.historyPage.value = { ...firstPage };
      this.partialHistory = true;
      this.firstHistoryPage = { ...firstPage };
    }
    return trimmed;
  }

  /** Controller-owned keyset paging; transcript components never call paging IPC directly. */
  async loadOlder(limit = 50): Promise<number> {
    if (!this.historyHasMore || this.isLoadingOlder) return 0;
    this.isLoadingOlder = true;
    try {
      const { ipcRenderer } = await import('@pkg/utils/ipcRenderer');
      const cursor = this.historyCursor;
      const beforeMessageId = cursor ? undefined : this.thread.value.messages[0]?.id;
      const result = await ipcRenderer.invoke('chat-messages:load-before', {
        threadId: this.thread.value.id,
        cursor: cursor ?? undefined,
        // No cursor yet (e.g. a cached partial tail): page back from the oldest held message.
        beforeMessageId,
        limit,
      });
      if (!result?.success) return 0;
      // A live trim or restore may re-anchor while IPC is in flight. Discard
      // that stale page so it cannot replace the newer contiguous boundary.
      if (this.historyCursor !== cursor || (!cursor && this.thread.value.messages[0]?.id !== beforeMessageId)) return 0;
      const page = result as { data?: Message[]; hasMore?: boolean; cursor?: string | null };
      this.prependOlder(page.data ?? [], { hasMore: page.hasMore === true, cursor: page.cursor ?? null }, cursor !== null);
      return page.data?.length ?? 0;
    } catch (error) {
      console.error('[ChatController] older message page failed:', error);
      return 0;
    } finally {
      this.isLoadingOlder = false;
    }
  }

  prependOlder(messages: Message[], page?: ThreadHistoryPage, cursorUsed = this.historyCursor !== null): void {
    const current = this.thread.value.messages;
    const { prefixed, filteredCurrent, replacedTailIds } = this.reconciler.reconcilePrependOlder(messages, current);
    for (const id of replacedTailIds) this.dirtySet.discardMessage(id);
    // Preserve hasMore on a duplicate-only terminal cursor page; its advanced
    // cursor gets one final empty request to confirm exhaustion.
    const previousCursor = this.historyCursor;
    const expectEmptyTerminalCursorPage = page && this.pendingEmptyTerminalCursor;
    if (page) this.pendingEmptyTerminalCursor = false;
    const duplicateOnlyTerminalCursorPage = Boolean(page && messages.length > 0 &&
      prefixed.length === 0 && !page.hasMore && typeof page.cursor === 'string' && page.cursor !== previousCursor);
    const emptyTerminalCursorPage = cursorUsed && expectEmptyTerminalCursorPage &&
      messages.length === 0 && !page?.hasMore;
    if (page && (prefixed.length > 0 || messages.length > 0 || page.hasMore || emptyTerminalCursorPage)) {
      this.setHistoryPage(messages.length > 0 && prefixed.length === 0 && !page.hasMore
        ? { ...page, hasMore: this.historyHasMore }
        : page);
      if (duplicateOnlyTerminalCursorPage) this.pendingEmptyTerminalCursor = true;
    }
    if (!prefixed.length && !replacedTailIds.length) return;
    if (prefixed.length > 0) this.olderPagesLoaded++;
    this.thread.value = { ...this.thread.value, messages: [...prefixed, ...filteredCurrent] };
  }

  releaseOlderPages(): void {
    if (!this.olderPagesLoaded) return;
    this.olderPagesLoaded = 0;
    const currentMessages = this.thread.value.messages;
    const messages = this.trimToWindow(currentMessages);
    const droppedRows = messages.length < currentMessages.length;
    this.thread.value = { ...this.thread.value, messages };
    // If trimming dropped rows, trimToWindow already re-anchored before the
    // visible suffix. Otherwise restore the initial page's cursor.
    const firstPage = this.firstHistoryPage;
    if (firstPage && !droppedRows) {
      this.pendingEmptyTerminalCursor = false;
      this.historyCursor = firstPage.cursor;
      this.historyHasMore = firstPage.hasMore;
      this.historyPage.value = { ...firstPage };
      this.partialHistory = firstPage.hasMore;
    }
  }

  appendMessage(m: Message): void {
    m = this.stampAuthor(m);
    const appended = [...this.thread.value.messages, m];
    const messages = this.olderPagesLoaded ? appended : this.trimToWindow(appended);
    this.thread.value = {
      ...this.thread.value,
      messages,
      updatedAt: Date.now(),
    };
    this.markMessageDirty(m);
    this.bus.emit({ kind: 'messageAppended', threadId: this.thread.value.id, message: m });
    this.persist();
  }

  /** Insert a retry's active row beside its retired audit row, keeping the visible reply in place. */
  appendMessageAtProducerPosition(message: Message): void {
    const producer = message.producer;
    if (!producer || producer.producerKind !== 'assistant_reply') {
      this.appendMessage(message);
      return;
    }
    const messages = this.thread.value.messages;
    const retiredIndex = messages.findLastIndex(candidate => candidate.superseded === true &&
      candidate.producer?.replyId === producer.replyId && candidate.producer.segment === producer.segment);
    if (retiredIndex < 0) {
      this.appendMessage(message);
      return;
    }

    const stamped = this.stampAuthor(message);
    const next = [...messages];
    next.splice(retiredIndex + 1, 0, stamped);
    const bounded = this.olderPagesLoaded ? next : this.trimToWindow(next);
    this.thread.value = { ...this.thread.value, messages: bounded, updatedAt: Date.now() };
    this.markMessageDirty(stamped);
    this.bus.emit({ kind: 'messageAppended', threadId: this.thread.value.id, message: stamped });
    this.persist();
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

  confirmHeartbeat(status: ChatHeartbeatStatus): boolean {
    if (status.threadId !== this.thread.value.backendThreadId) return false;
    const current = this.heartbeat.value;
    if (current?.threadId === status.threadId && (current.revision ?? 0) > (status.revision ?? 0)) return false;
    this.heartbeat.value = status;
    return true;
  }

  setStatusReport(report: string | null): void {
    const normalized = typeof report === 'string' ? report.trim() : '';
    const next = normalized || null;
    if (this.statusReport.value === next && (this.thread.value.statusReport ?? null) === next) return;
    this.statusReport.value = next;
    this.thread.value = { ...this.thread.value, statusReport: next };
    this.persist();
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
      : knownIndex === undefined ? messages.findIndex(m => m.id === id) : -1;
    if (idx < 0) return;
    const next = [...this.thread.value.messages];
    next[idx] = { ...next[idx], ...patch } as Message;
    this.thread.value = { ...this.thread.value, messages: next, updatedAt: Date.now() };
    if (next[idx].id !== id) {
      this.dirtySet.markMessageRemoved(id);
      this.dirtySet.markMessageDirty(next[idx]);
    } else {
      this.markMessageDirty(next[idx]);
    }
    this.bus.emit({ kind: 'messageUpdated', threadId: this.thread.value.id, messageId: id, patch });
    this.persist();
  }

  /** Mark every transcript segment from one provider attempt as inactive, retaining its audit row. */
  supersedeProducerAttempt(producerId: ProducerIdentity, supersededBy: ProducerIdentity): number {
    let updated = 0;
    const messages = this.thread.value.messages;
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      const producer = message.producer;
      if (!producer || producer.producerKind !== producerId.producerKind || producer.runId !== producerId.runId ||
        producer.replyId !== producerId.replyId || producer.attempt !== producerId.attempt || producer.streamId !== producerId.streamId) continue;
      if (message.superseded === true && this.sameProducerIdentity(message.supersededBy, supersededBy)) continue;
      this.updateMessage(message.id, { superseded: true, supersededBy }, index);
      updated++;
    }
    return updated;
  }

  isProducerAttemptSuperseded(producerId: ProducerIdentity): boolean {
    return this.thread.value.messages.some(message => message.superseded === true &&
      this.sameProducerAttempt(message.producer, producerId));
  }

  private sameProducerAttempt(left: ProducerIdentity | undefined, right: ProducerIdentity): boolean {
    return !!left && left.producerKind === right.producerKind && left.runId === right.runId && left.replyId === right.replyId &&
      left.attempt === right.attempt && left.streamId === right.streamId;
  }

  private sameProducerIdentity(left: ProducerIdentity | undefined, right: ProducerIdentity): boolean {
    return this.sameProducerAttempt(left, right) && left?.segment === right.segment;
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
    this.persist();
  }

  removeMessage(id: MessageId): void {
    if (this.thread.value.remote) return;
    this.recordRemovals([id]);
    this.markMessageRemoved(id);
    this.thread.value = {
      ...this.thread.value,
      messages:  this.thread.value.messages.filter(m => m.id !== id),
      updatedAt: Date.now(),
    };
    this.bus.emit({ kind: 'messageRemoved', threadId: this.thread.value.id, messageId: id });
    this.persist();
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
    this.recordRemovals(removedIds);
    for (const id of removedIds) this.markMessageRemoved(id);
    this.thread.value = {
      ...this.thread.value,
      messages:  msgs.slice(0, userIdx + 1),
      updatedAt: Date.now(),
    };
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
    // Forks need the bounded visible slice, but thread metadata should not
    // trigger a second copy/merge of every loaded message.
    const snap = this.snapshotMetadata();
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
    this.writeStaged([...this.staged.value, a]);
  }

  unstageAttachment(id: AttachmentId): void {
    this.writeStaged(this.staged.value.filter(a => a.id !== id));
  }

  clearStagedAttachments(): void {
    this.writeStaged([]);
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
      this.writeArtifacts({ list: this.artifacts.value.list, activeId: existing.id });
      this.recordArtifactOpen(existing.id);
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
    this.writeArtifacts({
      list:     [...this.artifacts.value.list, artifact],
      activeId: artifact.id,
    });
    this.recordArtifactOpen(artifact.id);
    this.bus.emit({ kind: 'artifactOpened', threadId: this.thread.value.id, artifactId: artifact.id });
    return artifact.id;
  }

  private recordArtifactOpen(artifactId: ArtifactId): void {
    this.artifactOpenSequence += 1;
    this.artifactOpens.value = { artifactId, sequence: this.artifactOpenSequence };
  }

  switchArtifact(id: ArtifactId): void {
    if (!this.artifacts.value.list.some(a => a.id === id)) return;
    this.writeArtifacts({ ...this.artifacts.value, activeId: id });
  }

  closeArtifact(id: ArtifactId): void {
    const list = this.artifacts.value.list.filter(a => a.id !== id);
    const activeId = this.artifacts.value.activeId === id
      ? (list[0]?.id ?? null)
      : this.artifacts.value.activeId;
    this.writeArtifacts({ list, activeId });
    this.bus.emit({ kind: 'artifactClosed', threadId: this.thread.value.id, artifactId: id });
  }

  updateArtifact(id: ArtifactId, patch: Partial<Artifact>): void {
    const list = this.artifacts.value.list.map(a =>
      a.id === id ? { ...a, ...patch, updatedAt: Date.now() } : a,
    );
    this.writeArtifacts({ ...this.artifacts.value, list });
  }

  /** Reconcile a DB-backed artifact without emitting open/close intents back to main. */
  syncArtifact(artifact: Artifact, focus = false): void {
    const existing = this.artifacts.value.list.some(item => item.id === artifact.id);
    const list = existing
      ? this.artifacts.value.list.map(item => item.id === artifact.id ? artifact : item)
      : [...this.artifacts.value.list, artifact];
    this.writeArtifacts({
      list,
      activeId: focus || !existing ? artifact.id : this.artifacts.value.activeId,
    });
  }

  /** Replace only DB-backed tabs; transient workflow/patch tabs are untouched. */
  syncPersistentArtifacts(artifacts: Artifact[]): void {
    const transient = this.artifacts.value.list.filter(item => !item.persistent);
    const list = [...transient, ...artifacts];
    const activeId = list.some(item => item.id === this.artifacts.value.activeId)
      ? this.artifacts.value.activeId
      : (artifacts[0]?.id ?? transient[0]?.id ?? null);
    this.writeArtifacts({ list, activeId });
  }

  /** Remove a DB-backed tab after a main-process close/delete push, without another close IPC. */
  removeSyncedArtifact(id: ArtifactId): void {
    const list = this.artifacts.value.list.filter(item => item.id !== id);
    const activeId = this.artifacts.value.activeId === id
      ? (list[0]?.id ?? null)
      : this.artifacts.value.activeId;
    this.writeArtifacts({ list, activeId });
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

  selectForChat(model: ModelDescriptor, providerId: string | null, agentId: string | null = null, effort: string | null = null): void {
    this.thread.value = { ...this.thread.value, providerId, agentId, effort, updatedAt: Date.now() };
    this.switchModel(model);
    this.persist();
  }

  /** A person picked this model / provider / agent for the chat (never call it for system selections). */
  selectForChatByHuman(model: ModelDescriptor, providerId: string | null, agentId: string | null = null, effort: string | null = null): void {
    this.liveEdits.record({ model, providerId, agentId, effort });
    this.selectForChat(model, providerId, agentId, effort);
  }

  /** A person chose where this chat's runs execute. */
  setRunLocationByHuman(runLocation: 'vm' | 'container'): void {
    this.liveEdits.record({ runLocation });
    this.thread.value = { ...this.thread.value, runLocation };
    this.persist();
  }

  /**
   * The remote session (re)binds this chat to a device thread, optionally with the messages
   * that came with it. A deliberate write: a restore keeps it over the stored binding.
   * The caller persists once its whole update is applied.
   */
  bindRemote(remote: RemoteThreadBinding | undefined, messages?: readonly Message[]): void {
    this.liveEdits.record({ remote: remote ?? null });
    this.recordRemovals((remote?.removedFromCache ?? []) as MessageId[]);
    for (const id of remote?.removedFromCache ?? []) this.markMessageRemoved(id as MessageId);
    let reconciledMessages: Message[] | undefined;
    if (messages) {
      const currentById = new Map(this.thread.value.messages.map(message => [String(message.id), message]));
      reconciledMessages = messages.map(message => {
        const current = currentById.get(String(message.id));
        const reconciled = current ? this.timestamps.keepDurableCreatedAt(message, current) : message;
        if (!current || (current !== reconciled && !this.comparator.sameMessage(current, reconciled))) {
          this.markMessageDirty(reconciled);
        }
        return reconciled;
      });
    }
    this.thread.value = { ...this.thread.value, remote, ...(reconciledMessages ? { messages: reconciledMessages } : {}) };
  }

  /** What this chat has recorded for its remote binding; hand it to rollbackRemote to undo a tentative bind. */
  recordedRemote(): RecordedField<'remote'> {
    return this.liveEdits.recorded('remote');
  }

  /**
   * Undo a tentative bind (a remote send that failed): the binding goes back to `remote` and the
   * record to exactly `prior`. A rollback is not a deliberate clear, so it never records one.
   * The caller persists.
   */
  rollbackRemote(remote: RemoteThreadBinding | undefined, prior: RecordedField<'remote'>): void {
    this.liveEdits.restore('remote', prior);
    this.thread.value = { ...this.thread.value, remote };
  }

  // ─── Title ──────────────────────────────────────────────────────
  renameThread(title: string): void {
    this.thread.value = { ...this.thread.value, title, updatedAt: Date.now() };
    this.bus.emit({ kind: 'titleChanged', threadId: this.thread.value.id, title });
    this.persist();
  }

  /** A person renamed the chat (automatic titles use renameThread). */
  renameByHuman(title: string): void {
    this.liveEdits.record({ title });
    this.renameThread(title);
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
    const wasOffline = this.connection.value !== 'online';
    this.connection.value = state;
    this.bus.emit({ kind: 'connectionChanged', threadId: this.thread.value.id, state });
    // A transport that recovers after mount needs a fresh durable pull before
    // its queue resumes; the initial mount is covered by requester setup.
    if (state === 'online' && wasOffline) this.requestResumeSnapshot();
  }

  // ─── Run-state transitions (the ONLY way runState changes) ──────
  transitionRun(ev: RunEvent): void {
    const from = this.runState.value;
    const to = nextRunState(from, ev);
    if (to === from) return;
    const fromMessageId = 'messageId' in from ? from.messageId : undefined;
    const toMessageId = 'messageId' in to ? to.messageId : undefined;
    if (isRunning(to) !== isRunning(from) || (isRunning(to) && fromMessageId !== toMessageId)) {
      this.runGenerationCounter++;
    }
    this.runState.value = to;
    const leftLimitPause = from.phase === 'paused' && from.reason === 'limit'
      && (to.phase !== 'paused' || to.reason !== 'limit');
    const clearsStatusReport = to.phase === 'idle'
      || to.phase === 'error'
      || (to.phase === 'paused' && to.reason !== 'limit')
      || leftLimitPause;
    if (clearsStatusReport) this.setStatusReport(null);
    this.bus.emit({ kind: 'runStateChanged', threadId: this.thread.value.id, from, to });
    if (!isRunning(to)) {
      const completedUnconfirmed = this.queue.value.filter(message => message.deliveryStatus === 'accepted_unconfirmed' && !message.cancelledByStop);
      if (completedUnconfirmed.length) {
        const completedIds = new Set(completedUnconfirmed.map(message => message.sendId));
        this.writeQueue(this.queue.value.filter(message => !completedIds.has(message.sendId)));
        this.persist();
      }
      const hasDelivered = this.queue.value.some(message => message.deliveryStatus === 'delivered');
      const hasStuckDeliveringSteer = this.queue.value.some(
        message => message.deliveryStatus === 'delivering'
          && message.route === 'steer'
          && !this.dispatchingQueuedIds.has(String(message.id)),
      );
      if (hasDelivered || hasStuckDeliveringSteer) {
        // The run that held delivered steers is over; any non-active delivering steer
        // whose receipt never arrived resets to pending (keeping sendId for backend dedupe).
        this.writeQueue(this.queue.value
          .filter(message => message.deliveryStatus !== 'delivered')
          .map(message => (
            message.deliveryStatus === 'delivering'
            && message.route === 'steer'
            && !this.dispatchingQueuedIds.has(String(message.id))
              ? { ...message, deliveryStatus: 'pending' as const, deliveryError: 'delivery unconfirmed' }
              : message
          )));
        this.persist();
      }
    }
    if (!isRunning(to) && this.queue.value.length > 0 && to.phase === 'idle') {
      // Drain the queue when idle.
      queueMicrotask(() => this.drainQueueIfIdle());
    }
  }

  /** Restore renderer-local running UI after a live thread moves to another window. */
  restoreActiveRun(): void {
    if (this.isRunning.value) return;
    const lastMessage = this.thread.value.messages.at(-1);
    if (lastMessage?.kind === 'streaming') {
      this.transitionRun({ type: 'stream', messageId: lastMessage.id });
      return;
    }
    this.transitionRun({ type: 'think', messageId: lastMessage?.id ?? newMessageId() });
  }

  /** Apply backend-authoritative idle before settling running tool cards. */
  reconcileIdleFromBackend(cutoff = Date.now(), tabId = this.tabId): void {
    const wasRunning = this.isRunning.value;
    if (wasRunning) this.transitionRun({ type: 'idle' });
    this.reconcileIdleHandler?.();
    this.settleInterruptedToolSteps(cutoff);
    if (wasRunning && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('sulla:chat-running', {
        detail: { tabId, running: false },
      }));
    }
  }

  // ─── Serialization / hydration ──────────────────────────────────
  serialize(): ThreadState {
    const state = this.snapshot();
    this.bus.emit({ kind: 'threadSerialized', threadId: this.thread.value.id });
    return state;
  }

  /** Bounded copy for restore handoffs; never snapshots every loaded transcript row. */
  serializeCacheTail(): ThreadState {
    return this.snapshotCacheTail();
  }

  /** Requeue durable outbox entries after database restore/merge has settled. */
  restoreOutbox(messageIds: readonly string[], removedMessageIds: readonly string[], messages: readonly Message[] = []): string[] {
    const reconciled = this.reconciler.reconcileOutbox(messageIds, messages, this.thread.value.messages);
    for (const message of reconciled.dirtyToUpsert) {
      this.dirtySet.markMessageDirty(message);
    }
    if (reconciled.staleOutboxIds.length > 0) {
      this.persister?.acknowledgeOutboxMessages?.(this.thread.value.id, reconciled.staleOutboxIds);
    }
    const removed = new Set(removedMessageIds.map(String));
    if (removed.size > 0) {
      this.recordRemovals([...removed].map(id => id as MessageId));
      for (const id of removed) this.dirtySet.markMessageRemoved(id as MessageId);
      const messagesWithoutRemoved = this.thread.value.messages.filter(message => !removed.has(String(message.id)));
      if (messagesWithoutRemoved.length !== this.thread.value.messages.length) {
        this.thread.value = { ...this.thread.value, messages: messagesWithoutRemoved };
      }
    }
    if (reconciled.dirtyToUpsert.length > 0 || removed.size > 0) this.persist();
    return reconciled.unresolvedMessageIds;
  }

  /** Discard unreconciled pre-restore/cached dirty ids while preserving post-mount mutations. */
  discardUnreconciledDirtyMessages(ids: ReadonlySet<string>): void {
    this.dirtySet.discardMessages(ids);
  }

  /** True when the controller has unacknowledged dirty messages or removals. */
  hasPendingDirtyChanges(): boolean {
    return this.dirtySet.hasPendingChanges();
  }

  /** Message ids currently pending persistence (including writes still inside the debounce window). */
  pendingDirtyMessageIds(): readonly MessageId[] {
    return this.dirtySet.dirtyMessageIds();
  }

  // Every live write to queue / staged / artifacts goes through these, so an id the chat removes is
  // recorded at the removal (LiveThreadEdits) and an older stored copy can't bring it back.
  private writeQueue(next: QueuedMessage[]): void {
    this.liveEdits.replaced('queue', this.queue.value, next);
    this.queue.value = next;
  }

  private writeStaged(next: Attachment[]): void {
    this.liveEdits.replaced('staged', this.staged.value, next);
    this.staged.value = next;
  }

  private writeArtifacts(next: { list: Artifact[]; activeId: ArtifactId | null }): void {
    this.liveEdits.replaced('artifacts', this.artifacts.value.list, next.list);
    this.artifacts.value = next;
  }

  private snapshot(): ThreadState {
    const thread = this.thread.value;
    const messages = thread.remote
      ? thread.messages.filter(message => message.kind !== 'streaming' || message.superseded === true)
      : thread.messages;
    const state: ThreadState = {
      thread:           { ...thread, messages: this.mergeMessagesByProducerKey(messages, messages) },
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
      ...(this.partialHistory ? { partialHistory: true } : {}),
      ...(this.liveEdits.active ? { settingsPatch: this.liveEdits.patch() } : {}),
    };
    return state;
  }

  /**
   * Fill in canonical history (e.g. the full DB thread) behind a tail-only cached copy.
   * Messages already here win, since they may be newer or edited; messages the canonical
   * list does not have yet stay after it. Nothing else in the chat changes.
   */
  mergeCanonicalHistory(canonical: readonly Message[], page?: ThreadHistoryPage): void {
    const current = this.thread.value.messages;
    const reconciled = this.reconciler.reconcileMessages({
      canonical,
      live: current,
      removedBeforeMerge: this.removedBeforeMerge,
      page,
      isRemote: Boolean(this.thread.value.remote),
      existingDirtyIds: this.dirtySet.dirtyMessageIds().map(String),
    });

    for (const id of reconciled.idsToDiscardFromDirty) this.dirtySet.discardMessage(id);
    for (const message of reconciled.dirtyToUpsert) this.markMessageDirty(message);

    if (page) {
      this.firstHistoryPage = { ...page };
      this.setHistoryPage(page);
    } else {
      // Legacy callers pass only an explicitly complete canonical list.
      this.firstHistoryPage = { hasMore: false, cursor: null };
      this.setHistoryPage({ hasMore: false, cursor: null });
      this.removedBeforeMerge.clear();
    }

    if (reconciled.merged.length !== current.length || !reconciled.merged.every((message, index) => message === current[index])) {
      this.thread.value = { ...this.thread.value, messages: reconciled.merged };
    }
    this.persister?.refreshCache?.(this.snapshotCacheTail());
    if (reconciled.dirtyToUpsert.length > 0) this.persist();
  }

  /**
   * Settle tool cards only after the backend confirms this thread is idle.
   * Hydration is deliberately non-authoritative: another renderer can mount
   * while the backend graph and its tool call are still live.
   */
  settleInterruptedToolSteps(cutoff = Date.now()): void {
    if (this.isRunning.value) return;

    const now = Date.now();
    let changed = false;
    for (const [index, message] of this.thread.value.messages.entries()) {
      if (message.kind !== 'tool' || message.status !== 'running') continue;
      const metadata = typeof message.meta === 'object' && message.meta !== null ? message.meta : undefined;
      const step = metadata?.step;
      const startedAt = typeof step?.startedAt === 'number' && Number.isFinite(step.startedAt) ? step.startedAt : message.createdAt;
      if (startedAt > cutoff) continue;
      const endedAt = typeof step?.endedAt === 'number' && Number.isFinite(step.endedAt) ? step.endedAt : undefined;
      if (endedAt !== undefined && typeof step?.ok === 'boolean') {
        this.updateMessage<ToolMessage>(message.id, {
          status: step.ok ? 'ok' : 'error',
          error: step.ok ? undefined : message.error ?? 'Tool step failed.',
        }, index);
        changed = true;
        continue;
      }

      const settledAt = endedAt ?? now;
      this.updateMessage<ToolMessage>(message.id, {
        status: 'error',
        error: message.error ?? 'Interrupted after app restart.',
        ...(step ? { meta: { ...metadata, step: {
          ...step,
          endedAt: settledAt,
          durationMs: typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)
            ? step.durationMs
            : Number.isFinite(step.startedAt) ? Math.max(0, settledAt - step.startedAt) : 0,
          ok: false,
        } } } : {}),
      }, index);
      changed = true;
    }
    if (changed) this.persist();
  }

  /**
   * Take on a restored thread state while keeping what the chat made live
   * during the read, by the same rule the store uses (RestoredThreadMerger):
   * settings are the stored ones except every field the chat deliberately set;
   * messages, queued sends, staged attachments and artifacts merge by id.
   * Anything removed while the read was pending stays removed.
   */
  adoptRestoredState(state: ThreadState, page?: ThreadHistoryPage): void {
    // The backend owns the run, so the live run state stays.
    const runState = this.runState.value;
    const snapshot = this.snapshot();
    const live = { ...snapshot, thread: { ...snapshot.thread, messages: this.thread.value.messages } };
    const historyPage = page ?? { hasMore: state.partialHistory === true, cursor: this.historyCursor };
    const reconciled = this.reconciler.reconcileState(state, live, {
      removedBeforeMerge: this.removedBeforeMerge,
      page: historyPage,
      isRemote: Boolean(state.thread.remote ?? live.thread.remote),
      existingDirtyIds: this.dirtySet.dirtyMessageIds().map(String),
    });

    for (const id of reconciled.idsToDiscardFromDirty) this.dirtySet.discardMessage(id);
    for (const message of reconciled.dirtyToUpsert) this.markMessageDirty(message);

    this.hydrate(reconciled.state);
    this.runState.value = runState;
    this.firstHistoryPage = { ...historyPage };
    this.setHistoryPage(historyPage);
    this.persister?.refreshCache?.(this.snapshotCacheTail());
  }

  /** The store has no copy of this thread: what the chat holds is the whole thread, settings included. */
  adoptMissingThread(): void {
    this.mergeCanonicalHistory([]);
    this.liveEdits.end();
  }

  /** Ids removed since the history was last complete (see adoptRestoredState). */
  removalsBeforeMerge(): ReadonlySet<MessageId> {
    return new Set(this.removedBeforeMerge);
  }

  private recordRemovals(ids: readonly MessageId[]): void {
    if (this.partialHistory) for (const id of ids) this.removedBeforeMerge.add(id);
  }

  hydrate(state: ThreadState): void {
    // The backend thread belongs to this tab's persona, not the stored blob.
    // DB-restored blobs often lack it; dropping it left per-chat features
    // (heartbeat, sub-agent cards) unable to find their backend thread.
    const previousThreadId = this.thread.value.id;
    const previousBackendThreadId = this.thread.value.backendThreadId;
    const backendThreadId = this.thread.value.backendThreadId ?? state.thread.backendThreadId;
    const mergedMessages = this.mergeMessagesByProducerKey(state.thread.messages, state.thread.messages);
    // Keep every row in a paged database result: its cursor is anchored before
    // that full page. Only cache snapshots are reduced to 60 rows below.
    const restoredMessages = mergedMessages;
    const messagesChanged = restoredMessages.length !== state.thread.messages.length ||
      restoredMessages.some((message, index) => message !== state.thread.messages[index]);
    const restored = messagesChanged ? { ...state.thread, messages: restoredMessages } : state.thread;
    this.thread.value = backendThreadId ? { ...restored, backendThreadId } : restored;
    // Never rehydrate a non-idle runState across a process restart.
    // The backend (ci.graphRunning via PersonaAdapter.syncRunState) is the
    // authoritative source for whether work is in flight; if we restored
    // `thinking`/`streaming`/`tool` from localStorage the composer would
    // show a stop button forever when the backend isn't actually running.
    this.runState.value = runIdle();
    this.queue.value = this.restoreQueuedMessages(state.queue);
    this.staged.value = [...state.staged];
    this.voice.value = state.voice;
    this.artifacts.value = this.restoreArtifacts(state);
    this.popover.value = popoverClosed();
    this.modals.value = { which: null };
    this.sidebar.value = state.sidebar;
    this.connection.value = state.connection;
    this.model.value = state.model;
    this.partialHistory = state.partialHistory === true;
    // A hydrated state is a whole thread, settings included.
    this.liveEdits.end();
    if (this.heartbeat.value?.threadId !== state.thread.backendThreadId) this.heartbeat.value = null;
    const sameThread = previousThreadId === state.thread.id
      && (!state.thread.backendThreadId || !previousBackendThreadId || previousBackendThreadId === state.thread.backendThreadId);
    if (state.thread.statusReport !== undefined) {
      this.statusReport.value = state.thread.statusReport ?? null;
    } else if (!sameThread) {
      this.statusReport.value = null;
    } else if (this.statusReport.value !== null) {
      this.thread.value = { ...this.thread.value, statusReport: this.statusReport.value };
    }
    this.bus.emit({ kind: 'threadHydrated', threadId: state.thread.id });
  }

  /** Merge replayed/restored rows by logical identity, keeping earliest valid createdAt and highest attempt/disposition. */
  private mergeMessagesByProducerKey(messages: readonly Message[], preferred: readonly Message[]): Message[] {
    return this.reconciler.deduplicateMessages(messages, preferred);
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

  private restoreQueuedMessages(queue: QueuedMessage[]): QueuedMessage[] {
    // A delivered steer is already in the backend run; restoring it as pending would send it twice.
    return queue.filter(message => message.deliveryStatus !== 'delivered').map(message => ({
      ...message,
      sendId: message.sendId ?? newHumanSendId(),
      route: message.route ?? (message.useCaseIntent || message.agentId || message.inputSource === 'voice' ? 'new_turn' : 'steer'),
      // A renderer restart cannot still be awaiting the old IPC receipt.
      // Re-dispatch with the stable sendId; the backend receipt ledger makes
      // that retry idempotent if the original delivery was already accepted.
      deliveryStatus: 'pending',
      enqueuedAtMs: message.enqueuedAtMs ?? message.queuedAt,
    }));
  }

  // ─── Helpers ────────────────────────────────────────────────────
  private markMessageDirty(message: Message): void {
    this.dirtySet.markMessageDirty(message);
  }

  private markMessageRemoved(messageId: MessageId): void {
    this.dirtySet.markMessageRemoved(messageId);
  }

  private snapshotMetadata(): ThreadState {
    const thread = this.thread.value;
    const remote = thread.remote;
    const cleanRemote = remote?.removedFromCache?.length
      ? (({ removedFromCache: _removed, ...binding }) => binding)(remote)
      : remote;
    return {
      thread: { ...thread, remote: cleanRemote, messages: [] },
      runState: this.runState.value,
      queue: [...this.queue.value],
      staged: [...this.staged.value],
      voice: this.voice.value,
      artifacts: [...this.artifacts.value.list],
      activeArtifactId: this.artifacts.value.activeId,
      popover: popoverClosed(),
      modals: { which: null },
      sidebar: this.sidebar.value,
      connection: this.connection.value,
      model: this.model.value,
      ...(this.partialHistory ? { partialHistory: true } : {}),
      ...(this.liveEdits.active ? { settingsPatch: this.liveEdits.patch() } : {}),
    };
  }

  private snapshotCacheTail(metadata = this.snapshotMetadata()): ThreadState {
    const durableMessages = MemoryWaitNoticeStatus.filterTransient(this.thread.value.messages);
    const allMessages = this.thread.value.remote
      ? durableMessages.filter(message => message.kind !== 'streaming' || message.superseded === true)
      : durableMessages;
    const tail = allMessages.slice(-CACHE_TAIL_MESSAGES);
    const cacheIsPartial = this.partialHistory || tail.length < allMessages.length;
    return {
      ...metadata,
      ...(cacheIsPartial ? { partialHistory: true } : {}),
      thread: { ...metadata.thread, messages: tail },
    };
  }

  /** Flush a debounced save at pagehide, hidden visibility, or beforeunload. */
  flushPersistence(): void {
    if (!this.persister) return;
    if (this.persistenceTimer) clearTimeout(this.persistenceTimer);
    this.persistenceTimer = undefined;
    this.dispatchPersistence();
    void this.persister.flushThread?.(this.thread.value.id);
  }

  private persist(): void {
    if (!this.persister) return;
    if (this.persistenceTimer) clearTimeout(this.persistenceTimer);
    this.persistenceTimer = setTimeout(() => {
      this.persistenceTimer = undefined;
      this.dispatchPersistence();
    }, 20);
  }

  private dispatchPersistence(): void {
    if (!this.persister) return;
    const metadata = this.snapshotMetadata();
    const cacheState = this.snapshotCacheTail(metadata);
    const dirty = this.dirtySet.snapshot();
    const messages: Message[] = [];
    for (const message of dirty.messages) {
      if (message.kind === 'tts' || message.kind === 'interim' || MemoryWaitNoticeStatus.isTransientMessage(message)) {
        this.dirtySet.discardMessage(message.id);
        continue;
      }
      if (this.thread.value.remote && message.kind === 'streaming' && message.superseded !== true) {
        this.dirtySet.discardMessage(message.id);
        continue;
      }
      messages.push(message);
    }
    const saveDelta: ThreadSaveDelta = { state: metadata, cacheState, messages, removedMessageIds: dirty.removals };
    const acknowledge = (): void => this.dirtySet.acknowledge(dirty);
    try {
      if (this.persister.saveDelta) {
        void Promise.resolve(this.persister.saveDelta(saveDelta, acknowledge)).catch(error => {
          console.error('[ChatController] delta save dispatch failed:', error);
        });
      } else {
        // Legacy in-memory/test persisters receive the bounded cache tail, never the complete history.
        void Promise.resolve(this.persister.save(cacheState)).then(acknowledge).catch(error => {
          console.error('[ChatController] cache save dispatch failed:', error);
        });
      }
    } catch (error) { console.error('[ChatController] persist failed:', error); }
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

  /** With `existingId` the chat holds none of that thread's stored history yet, so it starts partial. */
  private fresh(existingId?: ThreadId): ThreadState {
    const thread: Thread = {
      id:        existingId ?? newThreadId(),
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
      ...(existingId ? { partialHistory: true } : {}),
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
