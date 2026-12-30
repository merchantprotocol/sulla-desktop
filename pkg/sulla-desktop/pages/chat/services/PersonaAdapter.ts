// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/*
  PersonaAdapter — bridges the existing ChatInterface (which owns the
  AgentPersonaService, queue, thread-id, and localStorage persistence)
  to the new ChatController.

  Direction of flow:
    • User input: ChatController.send() → adapter.send() → ChatInterface.send()
      → persona.addUserMessage → persona.messages grows → adapter syncs it
      back into ChatController.thread.messages.
    • Backend activity: persona.messages and persona.graphRunning → adapter
      watchers → ChatController.appendMessage/updateMessage + runState.

  The controller's own optimistic append is disabled via `sendHandler`
  so there's no duplication.
*/

import { watch, type ComputedRef, type WatchStopHandle } from 'vue';
import type { UseCaseIntentMetadata } from '@pkg/shared/useCaseSuggestions';
import { newHumanSendId, type HumanSendDispatch, type HumanSendPath } from '@pkg/shared/HumanSend';
import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';
import { CloudSyncMessageId } from '@pkg/shared/CloudSyncMessageId';

import { StreamUpdateScheduler } from './StreamUpdateScheduler';
import { OptimisticSendFeedback } from './OptimisticSendFeedback';
import { PaintOrTimeoutGate } from './PaintOrTimeoutGate';
import { VoiceAgentRouting } from './VoiceAgentRouting';
import { VoiceTranscriptTagger } from './VoiceTranscriptTagger';
import { ChatInterface, type ChatMessage as BackendMessage } from '../../agent/ChatInterface';
import { asArtifactId, asMessageId, newMessageId, type ArtifactId, type MessageId } from '../types/chat';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { A2aCardMarkup } from '../messages/a2aCardMarkup';
import { CHAT_PANE_REFERENCE_CHANNEL } from '@pkg/shared/chatPaneReference';
import { ChatPaneReferenceIntake } from './ChatPaneReferenceIntake';

import type { ChatController, SendOptions } from '../controller/ChatController';
import type {
  Artifact, ArtifactStatus, WorkflowPayload, WorkflowNode, WorkflowEdge, WorkflowRuntimeState,
} from '../models/Artifact';
import type { Attachment } from '../models/Attachment';
import type {
  Message, UserMessage, SullaMessage,
  ToolApprovalMessage, ToolQuestionMessage,
} from '../models/Message';
import type { ChatArtifactChangedEvent, ChatArtifactRecord } from '@pkg/shared/chatArtifacts';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';

export interface PersonaAdapterOptions {
  channelId?:          string;
  tabId?:              string;
  agentTabContractId?: string;
  agentTabThreadId?:   string;
  supportSessionId?:    string;
  supportSendBlocked?:  boolean;
  supportToolNames?:    string[];
  /** Resolves once initial canonical DB restore/merge finishes (used before hydrating agent-tab snapshots). */
  awaitRestoreReady?:   () => Promise<void>;
}

/** Matches transcript rows by durable logical identity even when legacy and canonical message IDs differ. */
class TranscriptLogicalIdentityIndex {
  private readonly byKey = new Map<string, number>();

  rebuild(transcript: readonly Message[]): void {
    this.byKey.clear();
    transcript.forEach((message, index) => this.indexMessage(message, index));
  }

  lookup(message: Message, extraToolRunId?: string): number | undefined {
    for (const key of this.keysFor(message, extraToolRunId)) {
      const index = this.byKey.get(key);
      if (index !== undefined) return index;
    }
    return undefined;
  }

  update(previous: Message | undefined, updated: Message | undefined, index: number): void {
    if (previous) {
      for (const key of this.keysFor(previous)) {
        if (this.byKey.get(key) === index) this.byKey.delete(key);
      }
    }
    if (updated) this.indexMessage(updated, index);
  }

  private indexMessage(message: Message, index: number): void {
    for (const key of this.keysFor(message)) {
      if (!this.byKey.has(key)) this.byKey.set(key, index);
    }
  }

  private keysFor(message: Message, extraToolRunId?: string): string[] {
    const keys: string[] = [];
    switch (message.kind) {
    case 'tool_approval':
      if (message.approvalId) keys.push(`approval:${ message.approvalId }`);
      break;
    case 'tool_question':
      if (message.questionId) keys.push(`question:${ message.questionId }`);
      break;
    case 'inline_file_reference':
      if (message.threadId && message.toolCallId && message.fileId) {
        keys.push(`inline-file:${ message.threadId }\0${ message.toolCallId }\0${ message.fileId }`);
      }
      break;
    case 'pane_reference':
      if (message.threadId && message.toolCallId) {
        keys.push(`pane-ref:${ message.threadId }\0${ message.toolCallId }`);
      }
      break;
    case 'user': {
      const meta = message.metadata as { inputProducerId?: unknown; sendId?: unknown } | undefined;
      const producerId = typeof meta?.inputProducerId === 'string' && meta.inputProducerId
        ? meta.inputProducerId
        : typeof meta?.sendId === 'string' && meta.sendId ? meta.sendId : undefined;
      if (producerId) keys.push(`user-producer:${ producerId }`);
      break;
    }
    case 'tool': {
      const runId = message.toolPayloadRef?.toolRunId
        || (typeof extraToolRunId === 'string' && extraToolRunId ? extraToolRunId : undefined)
        || this.decodeToolRunId(String(message.id));
      if (runId) keys.push(`tool-run:${ runId }`);
      const meta = message.meta;
      if (meta && typeof meta === 'object' && typeof meta.step?.stepId === 'string' && meta.step.stepId) {
        keys.push(`tool-step:${ meta.step.stepId }`);
      }
      break;
    }
    default:
      break;
    }
    return keys;
  }

  private decodeToolRunId(id: string): string | undefined {
    if (!id.startsWith('tool_')) return undefined;
    try {
      const decoded = decodeURIComponent(id.slice('tool_'.length));
      return decoded || undefined;
    } catch {
      return undefined;
    }
  }
}

type ProducerAwareBackendMessage = BackendMessage & {
  producer?: ProducerIdentity;
  superseded?: boolean;
  supersededBy?: ProducerIdentity | undefined;
  supersessionMarker?: boolean;
};

interface AgentTabSnapshotMessage {
  id?:        string;
  role?:      string;
  content?:   unknown;
  timestamp?: unknown;
  createdAt?: unknown;
  metadata?:  Record<string, unknown>;
}

export class PersonaAdapter {
  private projectorInstance?: BackendMessageProjector;
  private readonly voiceAgentRouting = new VoiceAgentRouting();
  private readonly voiceTranscriptTagger = new VoiceTranscriptTagger();
  private readonly optimisticSendFeedback: OptimisticSendFeedback;
  // Lets the optimistic bubble paint first, but a send never waits on paint.
  private readonly paintGate = new PaintOrTimeoutGate();
  private supportOptions: PersonaAdapterOptions;
  private ci:           ChatInterface;
  private readonly tabId?: string;
  private stopWatchers: WatchStopHandle[] = [];
  // Backend stream deltas can arrive faster than Vue can paint. Publish the
  // leading update immediately, then cap continuous updates to ~30fps. A pure
  // requestAnimationFrame scheduler can deadlock visibly under renderer
  // starvation: no paint means no callback, while Stop appears to fix it only
  // because the completion path flushes synchronously.
  private readonly messageSyncScheduler = new StreamUpdateScheduler(() => this.syncMessages());
  private readonly pendingA2aStatuses = new Map<string, NonNullable<BackendMessage['a2aDeliveryStatus']>>();

  /**
   * Mirrors ChatInterface.hasMessages — true once the user has sent their
   * first message in this tab (flag persisted in localStorage) OR there
   * are non-interim backend messages. ChatPage uses this to decide
   * whether to render EmptyState vs. Transcript, matching the old
   * BrowserTabChat semantics so restored thinking/tool crumbs from
   * localStorage don't suppress the landing on a fresh-looking tab.
   */
  readonly hasSentMessage: ComputedRef<boolean>;
  /** Backend graph thread used by spawn_agent's parent linkage. */
  get backendThreadId(): string | undefined { return this.ci.threadId.value }
  /** Backend ids we've seen (so we don't re-append duplicates on watcher fires). */
  private seen = new Set<string>();
  /** Backend status_report message ids already applied to ChatController.statusReport. */
  private seenStatusReports?: Set<string>;
  /** Pre-existing cached persona ids observed at construction; never replayed unless they mutate post-mount. */
  private preExistingBackendIds = new Set<string>();
  private disposed = false;
  /** Stable createdAt timestamps keyed by backend message id. */
  private firstSeenAt = new Map<string, number>();
  /** Wall-clock ms when a thinking bubble's `completed` flipped true. Stamped
   *  once per backend id so re-mapping a long-finished thinking bubble
   *  doesn't drift the frozen elapsed label. */
  private firstCompletedAt = new Map<string, number>();
  /** Thinking bubbles this window saw before they finished. */
  private seenRunning = new Set<string>();
  /** Hash of the last-mapped transcript Message per backend id, for skipping no-op updates. */
  private lastMappedHash = new Map<string, string>();
  /**
   * Cheap per-message fingerprint (primitive fields / lengths, not a full
   * serialize) used to skip mapBackendMessage()+stableHash() entirely for
   * messages that haven't actually changed since the last sync. See
   * rawSignature() for why this exists.
   */
  private lastRawSignature = new Map<string, string>();
  /** workflowRunId → artifactId, so repeated node events find the same artifact. */
  private workflowArtifacts = new Map<string, ArtifactId>();
  /** workflowRunId → name used when the artifact was first opened (stable across updates). */
  private workflowNames = new Map<string, string>();
  /** Backend id → artifactId for <workflow-artifact> blocks in text responses. */
  private staticWorkflowArtifacts = new Map<string, ArtifactId>();
  /** IDs of DB-backed artifacts currently reconciled into the controller. */
  private persistentArtifacts = new Set<string>();
  /** Optimistic user bubbles awaiting their backend echo, keyed by normalized text. */
  private readonly optimisticUserMessages = new Map<string, MessageId[]>();
  private lastSendHopKeydownAt?: number;
  private lastSendHopControllerAt?: number;
  private pendingSendHop?: { threadId: string; marks: Record<string, number>; origin: number; messageCount: number; route: HumanSendPath };

  constructor(
    private readonly controller: ChatController,
    opts: PersonaAdapterOptions = {},
    chatInterface?: ChatInterface,
  ) {
    this.tabId = opts.tabId;
    this.supportOptions = { ...opts };
    this.optimisticSendFeedback = new OptimisticSendFeedback(this.controller);
    this.ci = chatInterface ?? new ChatInterface(opts.channelId ?? 'sulla-desktop', opts.tabId, { restoreLegacyMessages: false });
    this.persistentArtifacts = new Set(
      this.controller.artifacts.value.list.filter(artifact => artifact.persistent).map(artifact => artifact.id),
    );
    this.controller.setBackendThreadId(this.ci.threadId.value ?? '');
    this.hasSentMessage = this.ci.hasMessages;

    const onSendHopKeydown = (event: Event) => { this.lastSendHopKeydownAt = Number((event as CustomEvent).detail); };
    const onSendHopController = (event: Event) => { this.lastSendHopControllerAt = Number((event as CustomEvent).detail); };
    window.addEventListener('sulla:send-hop-keydown', onSendHopKeydown);
    window.addEventListener('sulla:send-hop-controller', onSendHopController);
    this.stopWatchers.push(() => {
      window.removeEventListener('sulla:send-hop-keydown', onSendHopKeydown);
      window.removeEventListener('sulla:send-hop-controller', onSendHopController);
    });

    // Tell the controller to delegate send/stop/continue to us.
    this.controller.setSendHandler((text, attachments, opts) => this.send(text, attachments, opts?.inputSource, opts?.voiceTurnId, opts?.useCaseIntent, opts?.agentId, opts?.voiceIdentity, opts));
    this.controller.setInjectHandler((text, attachments, opts) => this.inject(text, attachments, opts));
    this.controller.setRunHandlers({
      onStop:     (sendIds) => this.ci.stop(sendIds),
      onContinue: () => this.ci.continueRun(),
      // Explicit retries must wait for the backend's terminal cancellation receipt before using a fresh send ID.
      onCancelSends: (sendIds) => this.ci.cancelHumanSends(sendIds),
      onReconcileIdle: () => this.ci.reconcileIdle(),
    });
    this.controller.setResumeSnapshotRequester(threadId => this.ci.requestResumeSnapshot(threadId));
    this.stopWatchers.push(() => this.controller.setResumeSnapshotRequester(undefined));
    this.stopWatchers.push(this.ci.onHumanSendReceipt(receipt => {
      if (receipt.status === 'cancelled' || receipt.status === 'rejected') this.removeOptimisticHumanMessage(receipt.sendId);
      this.controller.acknowledgeHumanSend(receipt);
    }));
    const onArtifactChanged = (_event: unknown, change: ChatArtifactChangedEvent) => {
      if (change?.threadId !== this.ci.threadId.value) return;
      this.applyPersistentArtifact(change.artifact, !!change.focus);
    };
    ipcRenderer.on('chat-artifacts:changed', onArtifactChanged);
    this.stopWatchers.push(() => ipcRenderer.removeListener('chat-artifacts:changed', onArtifactChanged));
    // "Showing in pane" chips: main sends them only to the tabs showing their chat; the intake re-checks the thread.
    const paneReferences = new ChatPaneReferenceIntake({
      backendThreadId:  () => this.ci.threadId.value,
      has:              id => this.controller.thread.value.messages.some(message => message.id === id),
      appendAndPersist: (message) => {
        this.controller.appendMessage(message);
        this.controller.persistThread();
      },
    });
    const onPaneReference = (_event: unknown, payload: unknown) => { paneReferences.accept(payload) };
    ipcRenderer.on(CHAT_PANE_REFERENCE_CHANNEL, onPaneReference);
    this.stopWatchers.push(() => ipcRenderer.removeListener(CHAT_PANE_REFERENCE_CHANNEL, onPaneReference));
    // The list came back "not ready" while the database was starting; load it now.
    const onDatabaseAvailable = () => {
      this.loadPersistentArtifacts(this.ci.threadId.value ?? '').catch(err =>
        console.warn('[PersonaAdapter] artifact load failed:', err));
    };
    ipcRenderer.on('database:available', onDatabaseAvailable);
    this.stopWatchers.push(() => ipcRenderer.removeListener('database:available', onDatabaseAvailable));

    const unsubscribeArtifactClose = this.controller.on('artifactClosed', (event) => {
      const threadId = this.ci.threadId.value;
      if (!threadId || !this.persistentArtifacts.has(event.artifactId)) return;
      ipcRenderer.invoke('chat-artifacts:close', {
        threadId,
        idOrName: event.artifactId,
      }).catch(err => console.warn('[PersonaAdapter] artifact close failed:', err));
    });
    this.stopWatchers.push(unsubscribeArtifactClose);
    this.loadPersistentArtifacts(this.ci.threadId.value ?? '').catch(err =>
      console.warn('[PersonaAdapter] artifact load failed:', err));
    this.watchOptimisticUserMessages();

    // Seed seen/signatures from pre-existing completed persona rows (e.g. sleep/wake)
    // without replaying history onto ChatController, while syncing any uncompleted
    // in-flight streaming/thinking bubbles so live turns stay visible and seal on run-end.
    this.seedPreExistingBackendMessages();
    // ChatPage starts DB restore before constructing this adapter but does not
    // await it. Re-check the seed boundary once canonical history has settled so
    // an initially empty controller is not mistaken for a new, all-missing tail.
    if (opts.awaitRestoreReady) {
      void opts.awaitRestoreReady().then(() => {
        if (!this.disposed) {
          // Publish any trailing live delta before reseeding signatures; otherwise
          // a just-completed row can be seeded with its final signature before
          // the queued sync gets a chance to map that final state.
          this.messageSyncScheduler.flush();
          this.seedPreExistingBackendMessages();
        }
      }).catch(error => console.warn('[PersonaAdapter] transcript restore wait failed:', error));
    }
    if (opts.agentTabContractId && opts.agentTabThreadId) {
      void this.acknowledgeAndHydrateAgentTab(opts.agentTabContractId, opts.agentTabThreadId);
    }

    // React to the persona's explicit scalar revision. Deep-watching the
    // message array traversed the entire transcript on every stream delta.
    this.stopWatchers.push(
      watch(() => this.ci.messagesRevision.value, () => this.messageSyncScheduler.schedule()),
    );

    // Drive the run-state machine from the backend. Also re-map every
    // message whenever `graphRunning` flips — the streaming/thinking
    // mappings use it as a completion fallback, so a transition to
    // idle must re-evaluate dangling bubbles even when the underlying
    // message objects haven't changed. Flushed immediately (not scheduled):
    // this fires at most twice per turn, and the run-state/UI should not
    // wait a frame behind it.
    this.stopWatchers.push(
      watch(() => this.ci.graphRunning.value, (running, previous) => {
        this.syncRunState(running);
        // Only invalidate and flush on real post-mount transitions; on immediate
        // mount (`previous === undefined`), pre-existing cached persona rows must
        // never be replayed onto ChatController.
        if (previous !== undefined) {
          // Only uncompleted streaming/thinking projections depend on run state.
          for (const message of this.ci.messages.value) {
            if (this.isUncompletedInFlightBubble(message)) {
              this.lastRawSignature.delete(message.id);
            }
          }
          this.messageSyncScheduler.flush();
        }
        // graphRunning starts false in each renderer, so its immediate value
        // cannot distinguish a stale card from a call still live in another
        // renderer. Settle only on a real backend true→false transition.
        if (previous === true && !running) {
          this.controller.settleInterruptedToolSteps();
          const threadId = this.ci.threadId.value;
          if (threadId) window.dispatchEvent(new CustomEvent('sulla:chat-run-ended', { detail: { threadId } }));
        }
        if (opts.tabId) {
          window.dispatchEvent(new CustomEvent('sulla:chat-running', {
            detail: { tabId: opts.tabId, running },
          }));
        }
      }, { immediate: true }),
    );

    // showContinueButton goes high on max_loops — mirror into paused(limit).
    this.stopWatchers.push(
      watch(() => this.ci.showContinueButton.value, (show) => {
        if (show) this.controller.transitionRun({ type: 'hitLimit' });
      }),
    );

    // Connection state — default to online. We DON'T mirror
    // `ci.loading.value` here: that flag is true for the entire duration
    // of an awaiting agent response (set on user send, cleared on reply),
    // which would make "Starting up…" stay lit the whole time Sulla is
    // working. A real cold-start signal should come from the model
    // selector (ChatPage owns that wiring); until then, hold online.
    this.controller.setConnection('online');

    const applyDecision = (_event: unknown, record: import('@pkg/shared/decisions').DecisionRecord) => {
      this.decisionStatus.set(record.id, record.status);
      this.decisionAttention.set(record.id, record.attention);
      this.decisionExpiry.set(record.id, record.expiresAt);
      for (const message of this.controller.thread.value.messages) {
        if (message.kind === 'tool_question' && message.questionId === record.id && message.expiresAt !== record.expiresAt) {
          this.controller.updateMessage<ToolQuestionMessage>(message.id, { expiresAt: record.expiresAt });
        }
      }
      const dismissed = record.attention === 'dismissed';
      const answered = record.status === 'answered' || record.attention === 'answered';
      if (!dismissed && !answered && ['pending', 'deferred'].includes(record.status)) return;
      for (const message of this.controller.thread.value.messages) {
        if (message.kind === 'tool_approval' && message.approvalId === record.id) {
          const nextDecision: ToolApprovalMessage['decision'] = record.status === 'approved'
            ? 'approved'
            : record.status === 'denied' ? 'denied' : 'timed_out';
          if (message.decision !== nextDecision || message.resolutionError !== undefined) {
            this.controller.updateMessage<ToolApprovalMessage>(message.id, {
              decision:        nextDecision,
              resolutionError: undefined,
            });
          }
        } else if (message.kind === 'tool_question' && message.questionId === record.id) {
          const nextStatus: ToolQuestionMessage['status'] = answered && !dismissed ? 'answered' : 'timed_out';
          const nextAnswers = answered && !dismissed && record.answers?.length ? record.answers : undefined;
          const answersChanged = nextAnswers !== undefined && !this.sameProjectedValue(message.answers, nextAnswers);
          if (message.status !== nextStatus || answersChanged || message.resolutionError !== undefined) {
            this.controller.updateMessage<ToolQuestionMessage>(message.id, {
              status: nextStatus,
              ...(nextAnswers !== undefined ? { answers: nextAnswers } : {}),
              resolutionError: undefined,
            });
          }
        }
      }
    };
    ipcRenderer.on('decisions:changed', applyDecision);
    this.stopWatchers.push(() => ipcRenderer.removeListener('decisions:changed', applyDecision));
    // Question and approval cards are rebuilt from history as "pending"; their real
    // outcome lives in the decisions store. Without this, every answered card from
    // an earlier session reopens after a restart and invites a second answer.
    ipcRenderer.invoke('decisions:list' as any)
      .then((records: import('@pkg/shared/decisions').DecisionRecord[]) => {
        for (const record of records ?? []) applyDecision(undefined, record);
        this.settleKnownDecisions();
      })
      .catch(() => undefined);
    // Cards also come back from the chat's local save, possibly after the list above
    // resolved; settle any of those against the known outcomes as they appear.
    this.stopWatchers.push(watch(() => this.controller.thread.value.messages.length, () => this.settleKnownDecisions()));

    const reconnectClaude = (_event: unknown, payload: { type?: string; providerId?: string; message?: string }) => {
      if (payload?.type !== 'provider-auth-reconnect-required' || payload.providerId !== 'claude-code') return;
      const createdAt = Date.now();
      this.controller.appendMessage({
        id:        asMessageId(`claude-reconnect-${ createdAt }`),
        kind:      'notice',
        text:      payload.message || 'Claude sign-in expired. Reconnect',
        action:    { label: 'Reconnect', kind: 'connect' },
        createdAt,
      });
      this.controller.persistThread();
    };
    ipcRenderer.on('provider-auth:reconnect-required' as any, reconnectClaude);
    this.stopWatchers.push(() => ipcRenderer.removeListener('provider-auth:reconnect-required' as any, reconnectClaude));

    // Approval bridge — when the user clicks approve/deny on a
    // ToolApproval card, the controller fires a `toolApprovalResolved`
    // bus event. Forward it to main via the `approval:resolve` IPC so
    // whichever backend tool is awaiting its decision unblocks. Keeps
    // the controller transport-free; only the adapter knows about IPC.
    const unsubscribeApproval = this.controller.on('toolApprovalResolved', (ev) => {
      ipcRenderer.invoke('approval:resolve', {
        approvalId: ev.approvalId,
        decision:   ev.decision,
        note:       ev.note,
      }).then(receipt => {
        if (!receipt.settled) throw new Error(receipt.reason || 'Request expired.');
        this.controller.updateMessage(ev.messageId, { decision: ev.decision, resolutionError: undefined } as any);
        this.controller.transitionRun({ type: 'approvalResolved' });
      }).catch(err => this.controller.updateMessage(ev.messageId, { resolutionError: String(err.message || err) } as any));
    });
    this.stopWatchers.push(unsubscribeApproval);

    // Question bridge — when the user answers a ToolQuestion card, the
    // controller fires a `toolQuestionAnswered` bus event. Forward it to
    // main via the `question:resolve` IPC so the backend tool awaiting the
    // answer unblocks. Same shape as the approval bridge above.
    const unsubscribeQuestion = this.controller.on('toolQuestionAnswered', (ev) => {
      ipcRenderer.invoke('question:resolve', {
        questionId: ev.questionId,
        answers:    ev.answers,
      }).then(receipt => {
        if (!receipt.settled) throw new Error(receipt.reason || 'Request expired.');
        this.controller.updateMessage(ev.messageId, { status: 'answered', answers: ev.answers, resolutionError: undefined, resolutionNote: receipt.late ? receipt.reason : undefined } as any);
        this.controller.transitionRun({ type: 'approvalResolved' });
      }).catch(err => this.controller.updateMessage(ev.messageId, { resolutionError: String(err.message || err) } as any));
    });
    this.stopWatchers.push(unsubscribeQuestion);

    // Speak bridge — the low-latency speak listener on the persona is the
    // canonical path for TTS. We forward every speak payload onto THIS tab's
    // controller bus, where its VoiceSessionAdapter plays it. (It used to be a
    // window event — every mounted chat tab heard it and spoke it, so two open
    // tabs meant two overlapping voices.)
    const unsubscribeSpeak = this.ci.onSpeakDispatch((text, _threadId, _seq, voiceTurnId) => {
      if (!text?.trim()) return;
      this.controller.requestSpeak(text, voiceTurnId ?? undefined);
    });
    this.stopWatchers.push(unsubscribeSpeak);

    // Token + cost mirror — persona.state is reactive so the computeds on
    // ChatInterface re-evaluate on every update. We watch the tuple and
    // push it into ChatController.usage so the token modal + any other
    // consumer reads a single source of truth.
    this.stopWatchers.push(
      watch(
        () => [
          this.ci.totalTokensUsed.value,
          this.ci.totalPromptTokens.value,
          this.ci.totalCompletionTokens.value,
          this.ci.totalInputCost.value,
          this.ci.totalOutputCost.value,
          this.ci.totalCost.value,
          this.ci.responseCount.value,
          this.ci.averageResponseTime.value,
          this.ci.tokensPerSecond.value,
        ] as const,
        ([total, prompt, completion, inputCost, outputCost, totalCost, count, avgMs, tps]) => {
          this.controller.setUsage({
            totalTokens:      total,
            promptTokens:     prompt,
            completionTokens: completion,
            inputCost,
            outputCost,
            totalCost,
            responseCount:    count,
            avgResponseMs:    avgMs,
            tokensPerSecond:  tps,
          });
        },
        { immediate: true },
      ),
    );
  }

  // ─── Intents dispatched by the controller ──────────────────────────
  private supportSessionMetadata():Record<string, unknown> {
    const options = this.supportOptions;
    return options?.supportSessionId ? {
      supportSessionId: options.supportSessionId,
      allowedToolNames: options.supportToolNames || [],
      supportContext: `Remote support session ${ options.supportSessionId }. Use only the support.* tools available in this session. The target scope is the user's Sulla runtime VM/services; never their host, Files, vault, passwords, or chats. Every tool call is visible in the session transcript and activity log.`,
    } : {};
  }

  setSupportSessionContext(supportSessionId?: string, supportToolNames: string[] = [], supportSendBlocked = false): void {
    this.supportOptions = { ...this.supportOptions, supportSessionId, supportSendBlocked, supportToolNames: [...supportToolNames] };
  }

  async send(text: string, attachments: Attachment[], inputSource?: 'voice', voiceTurnId?: string, useCaseIntent?: UseCaseIntentMetadata, intentAgentId?: string, voiceIdentity?: { voiceId: string; voiceLabel: string; isOwner: boolean; score: number }, sendOptions?: SendOptions): Promise<void> {
    if (this.supportOptions.supportSendBlocked) {
      if (sendOptions?.sendId) throw new Error('Remote support readiness has expired.');
      return;
    }
    const humanSend: HumanSendDispatch = {
      sendId: sendOptions?.sendId ?? newHumanSendId(),
      ...(sendOptions?.coalescedSendIds?.length ? { coalescedSendIds: [...sendOptions.coalescedSendIds] } : {}),
      route: sendOptions?.route ?? 'idle',
      path: sendOptions?.path ?? 'sent_fresh',
      enqueuedAtMs: sendOptions?.enqueuedAtMs ?? Date.now(),
      ...(sendOptions?.explicitSendNow ? { explicitSendNow: true } : {}),
    };
    // Optimistically render the user turn and thinking state before awaiting readiness IPC.
    const adapterStart = performance.now();
    const hopOrigin = this.lastSendHopKeydownAt ?? this.lastSendHopControllerAt ?? adapterStart;
    const hopMarks: Record<string, number> = {
      ...(this.lastSendHopKeydownAt ? { keydown: 0 } : {}),
      ...(this.lastSendHopControllerAt ? { controllerSend: Math.max(0, this.lastSendHopControllerAt - hopOrigin) } : {}),
      adapterStart: Math.max(0, adapterStart - hopOrigin),
    };
    this.lastSendHopKeydownAt = undefined;
    this.lastSendHopControllerAt = undefined;
    const optimistic = this.optimisticSendFeedback.show(
      text,
      attachments,
      humanSend.enqueuedAtMs,
      asMessageId(`user_${ humanSend.sendId }`),
      humanSend.sendId,
    );
    const optimisticRunMessageId = optimistic.id;
    const optimisticText = optimistic.text;
    hopMarks.userBubblePushed = performance.now() - hopOrigin;
    const pendingIds = this.optimisticUserMessages.get(optimisticText) ?? [];
    pendingIds.push(optimisticRunMessageId);
    this.optimisticUserMessages.set(optimisticText, pendingIds);
    hopMarks.thinkingShown = performance.now() - hopOrigin;
    const statusPromise = ipcRenderer.invoke('first-run-ai:connection-status' as any)
      .catch(() => ({ connected: false, loading: true }));
    const paintOutcome = await this.paintGate.wait();
    hopMarks[paintOutcome === 'painted' ? 'userBubblePainted' : 'paintGateTimedOut'] = performance.now() - hopOrigin;
    const aiStatus = await statusPromise;
    hopMarks.connectionStatusResolved = performance.now() - hopOrigin;
    if (!aiStatus.loading && !aiStatus.connected && this.controller.thread.value.providerId !== 'antigravity') {
      this.showDisconnectedFeedback(optimisticRunMessageId, optimisticText, text, attachments);
      this.writeSendHop(this.controller.thread.value.id, hopMarks, 'sent_fresh');
      if (sendOptions?.sendId) throw new Error('No connected AI provider accepted the message.');
      return;
    }
    const taggedText = inputSource === 'voice' && voiceIdentity
      ? this.agentTextForVoice(text, voiceIdentity)
      : text;
    this.ci.query.value = taggedText;
    const mapped = attachments
      .map(a => a.file ? fileToAttachmentInput(a.file) : a.fileRef?.mime.startsWith('image/') ? filesReferenceToAttachmentInput(a.fileRef) : null)
      .filter(Boolean) as Promise<{ mediaType: string; base64: string }>[];

    const resolved = await Promise.all(mapped);
    // An "Ask <agent>" chip routes this one turn through the existing explicit agentId override.
    const agentId = intentAgentId || this.voiceAgentRouting.resolve(inputSource, this.controller.thread.value.agentId);
    // Spoken turns are tagged so the backend answers in voice mode (<speak> → TTS).
    const selection = {
      ...(this.controller.thread.value.runLocation ? { runLocation: this.controller.thread.value.runLocation } : {}),
      ...(inputSource ? { inputSource } : {}),
      ...(voiceTurnId ? { voiceTurnId } : {}),
      ...(voiceIdentity ? { voiceIdentity } : {}),
      ...(agentId ? { agentId } : {}),
      ...(useCaseIntent ? { useCaseIntent } : {}),
      modelSelection: this.controller.thread.value.providerId && this.controller.model.value.id ? 'explicit' : 'default',
      ...(this.controller.thread.value.providerId ? { providerId: this.controller.thread.value.providerId } : {}),
      ...(this.controller.thread.value.providerId && this.controller.model.value.id ? { modelId: this.controller.model.value.id } : {}),
      ...(this.controller.thread.value.providerId && this.controller.model.value.id && this.controller.thread.value.effort ? { effort: this.controller.thread.value.effort } : {}),
      ...(this.supportSessionMetadata()),
      ...(attachments.some(a => a.fileRef) ? { fileReferences: attachments.filter(a => a.fileRef).map(a => ({ ...a.fileRef, name: a.name, attachmentId: a.id })) } : {}),
    };
    try {
      if (this.isQueuedSendCancelled(sendOptions)) {
        this.controller.removeMessage(optimisticRunMessageId);
        const remainingIds = this.optimisticUserMessages.get(optimisticText)?.filter(id => id !== optimisticRunMessageId) ?? [];
        if (remainingIds.length) this.optimisticUserMessages.set(optimisticText, remainingIds);
        else this.optimisticUserMessages.delete(optimisticText);
        return;
      }
      hopMarks.ipcSendIssued = performance.now() - hopOrigin;
      this.writeSendHop(this.controller.thread.value.id, { ...hopMarks }, undefined, 'ipcSendIssued');
      this.pendingSendHop = { threadId: this.controller.thread.value.id, marks: hopMarks, origin: hopOrigin, messageCount: this.ci.messages.value.length, route: 'sent_fresh' };
      if (this.supportOptions.supportSendBlocked) throw new Error('Remote support readiness has expired.');
      const sendPath = await this.ci.send(selection, resolved.length ? resolved : undefined, humanSend);
      if (sendPath === 'queued') {
        const canSteerExplicitSendNow = Boolean(sendOptions?.explicitSendNow)
          && !useCaseIntent
          && !intentAgentId
          && attachments.length === 0
          && inputSource !== 'voice';
        if (canSteerExplicitSendNow) {
          // Stale idle controller raced a live backend run on explicit Send now: steer live instead of re-queuing.
          const steerSend: HumanSendDispatch = { ...humanSend, route: 'steer', path: 'injected' };
          const injectPath = await this.ci.injectMessage(text, undefined, selection, steerSend);
          if (this.pendingSendHop) this.pendingSendHop.route = injectPath;
        } else {
          this.pendingSendHop = undefined;
          this.removeOptimisticHumanMessage(humanSend.sendId);
          if (sendOptions?.sendId) this.controller.markHumanSendQueued(sendOptions.sendId);
          this.writeSendHop(this.controller.thread.value.id, hopMarks, 'queued');
        }
      } else if (this.pendingSendHop) {
        this.pendingSendHop.route = sendPath ?? 'sent_fresh';
      }
    } catch (error) {
      this.pendingSendHop = undefined;
      this.controller.removeMessage(optimisticRunMessageId);
      const queuedIds = this.optimisticUserMessages.get(optimisticText)?.filter(id => id !== optimisticRunMessageId) ?? [];
      if (queuedIds.length) this.optimisticUserMessages.set(optimisticText, queuedIds);
      else this.optimisticUserMessages.delete(optimisticText);
      if (!this.ci.graphRunning.value) {
        this.controller.transitionRun({ type: 'error', message: 'Message could not be delivered' });
      }
      this.writeSendHop(this.controller.thread.value.id, hopMarks, humanSend.path ?? 'sent_fresh');
      throw error;
    }
    this.controller.setBackendThreadId(this.ci.threadId.value ?? '');
    // The message is already sent; a failed artifact refresh must not turn
    // send() into a rejection.
    await this.loadPersistentArtifacts(this.ci.threadId.value ?? '').catch(err =>
      console.warn('[PersonaAdapter] artifact load failed:', err));
  }

  private showDisconnectedFeedback(optimisticId: MessageId, optimisticText: string, text: string, attachments: Attachment[]): void {
    this.controller.removeMessage(optimisticId);
    const queuedIds = this.optimisticUserMessages.get(optimisticText)?.filter(id => id !== optimisticId) ?? [];
    if (queuedIds.length) this.optimisticUserMessages.set(optimisticText, queuedIds);
    else this.optimisticUserMessages.delete(optimisticText);
    this.controller.transitionRun({ type: 'idle' });
    const createdAt = Date.now();
    this.controller.appendMessage({
      id:        asMessageId(`no-ai-user-${ createdAt }`),
      kind:      'user',
      text:      text.trim() || '(attached)',
      attachments: attachments.map(a => ({ id: a.id, name: a.name, size: a.size, kind: a.kind, fileRef: a.fileRef })),
      createdAt,
    });
    this.controller.appendMessage({
      id:        asMessageId(`no-ai-notice-${ createdAt }`),
      kind:      'notice',
      text:      'Connect an AI model to start chatting',
      action:    { label: 'Connect', kind: 'connect' },
      createdAt: createdAt + 1,
    });
    this.controller.persistThread();
  }

  private agentTextForVoice(text: string, identity: { voiceId: string; voiceLabel: string; isOwner: boolean; score: number }): string {
    return this.voiceTranscriptTagger.agentText(text, identity);
  }

  private removeOptimisticHumanMessage(sendId: string): void {
    const messageId = asMessageId(`user_${ sendId }`);
    this.controller.removeMessage(messageId);
    for (const [text, ids] of this.optimisticUserMessages) {
      const remaining = ids.filter(id => id !== messageId);
      if (remaining.length) this.optimisticUserMessages.set(text, remaining);
      else this.optimisticUserMessages.delete(text);
    }
  }

  /** `stage` marks an interim line written before the send settles (e.g. when the IPC send is issued). */
  private writeSendHop(threadId: string, marks: Record<string, number>, route: HumanSendPath | undefined, stage?: 'ipcSendIssued'): void {
    ipcRenderer.send('send-hop:log', {
      threadId,
      messageCount: this.controller.messages.value.length,
      ...(route ? { route } : {}),
      ...(stage ? { stage } : {}),
      marks,
    });
  }

  private flushPendingSendHop(): void {
    const pending = this.pendingSendHop;
    if (!pending) return;
    this.pendingSendHop = undefined;
    this.writeSendHop(pending.threadId, pending.marks, pending.route);
  }

  private watchOptimisticUserMessages(): void {
    this.stopWatchers.push(watch(() => this.ci.messagesRevision.value, () => {
      if (!this.optimisticUserMessages.size && !this.pendingSendHop) return;
      this.reconcileOptimisticUserMessages();
      const pendingHop = this.pendingSendHop;
      const messages = this.ci.messages.value;
      if (pendingHop && this.hasNewAssistantText(messages, pendingHop.messageCount)) {
        requestAnimationFrame(() => {
          if (this.pendingSendHop !== pendingHop) return;
          pendingHop.marks.firstTokenPainted = performance.now() - pendingHop.origin;
          this.pendingSendHop = undefined;
          this.writeSendHop(pendingHop.threadId, pendingHop.marks, pendingHop.route);
        });
      }
    }));
  }

  private hasNewAssistantText(messages: BackendMessage[], messageCount: number): boolean {
    const start = Math.max(messageCount, messages.length - 20);
    for (let index = messages.length - 1; index >= start; index--) {
      const message = messages[index];
      if (message.role === 'assistant' && (message.kind === 'text' || message.kind === 'streaming') && message.content.length > 0) return true;
    }
    return false;
  }

  private reconcileOptimisticUserMessages(): void {
    if (!this.optimisticUserMessages.size) return;
    const tail = this.ci.messages.value.slice(-20);
    const transcript = this.controller.thread.value.messages;
    for (const message of tail) {
      if (message.role !== 'user' || this.seen.has(message.id)) continue;
      for (const [text, ids] of this.optimisticUserMessages) {
        if (!ids.length || !(message.content === text || message.content.endsWith(text) || (text === '(attached)' && (!message.content || message.content === '(image attached)')))) continue;
        const optimisticId = ids.shift()!;
        const existingIndex = transcript.findIndex(item => item.id === optimisticId);
        const existing = existingIndex >= 0 ? transcript[existingIndex] : undefined;
        const mapped = this.mapBackendMessage(message);
        if (mapped && existingIndex >= 0) {
          const preserved = this.keepCreatedAt(message.id, existing, mapped);
          this.controller.updateMessage(optimisticId, preserved as Partial<Message>, existingIndex);
          this.seen.add(message.id);
          this.lastRawSignature?.set(message.id, this.rawSignature(message));
        }
        else if (existingIndex >= 0) this.controller.removeMessage(optimisticId);
        if (!ids.length) this.optimisticUserMessages.delete(text);
        break;
      }
    }
  }

  /**
   * Inject a queued message into the running graph. Routes to
   * ChatInterface.injectMessage which either appends mid-run (if the
   * graph is still running) or sends normally (if it finished between
   * the user's click and this call).
   */
  async inject(text: string, attachments: Attachment[], sendOptions?: SendOptions): Promise<void> {
    if (this.supportOptions.supportSendBlocked) {
      throw new Error('Remote support readiness has expired.');
    }
    const humanSend: HumanSendDispatch = {
      sendId: sendOptions?.sendId ?? newHumanSendId(),
      ...(sendOptions?.coalescedSendIds?.length ? { coalescedSendIds: [...sendOptions.coalescedSendIds] } : {}),
      route: sendOptions?.route ?? 'steer',
      path: 'injected',
      enqueuedAtMs: sendOptions?.enqueuedAtMs ?? Date.now(),
      ...(sendOptions?.explicitSendNow ? { explicitSendNow: true } : {}),
    };
    const mapped = attachments
      .map(a => a.file ? fileToAttachmentInput(a.file) : a.fileRef?.mime.startsWith('image/') ? filesReferenceToAttachmentInput(a.fileRef) : null)
      .filter(Boolean) as Promise<{ mediaType: string; base64: string }>[];

    const resolved = await Promise.all(mapped);
    if (this.isQueuedSendCancelled(sendOptions)) return;
    const metadata = {
      ...(this.controller.thread.value.runLocation ? { runLocation: this.controller.thread.value.runLocation } : {}),
      ...(sendOptions?.inputSource ? { inputSource: sendOptions.inputSource } : {}),
      ...(sendOptions?.voiceTurnId ? { voiceTurnId: sendOptions.voiceTurnId } : {}),
      ...(sendOptions?.voiceIdentity ? { voiceIdentity: sendOptions.voiceIdentity } : {}),
      modelSelection: this.controller.thread.value.providerId && this.controller.model.value.id ? 'explicit' : 'default',
      ...(this.controller.thread.value.providerId ? { providerId: this.controller.thread.value.providerId } : {}),
      ...(this.controller.thread.value.providerId && this.controller.model.value.id ? { modelId: this.controller.model.value.id } : {}),
      ...(this.supportSessionMetadata()),
      ...(attachments.some(a => a.fileRef) ? { fileReferences: attachments.filter(a => a.fileRef).map(a => ({ ...a.fileRef, name: a.name, attachmentId: a.id })) } : {}),
    };
    const optimisticId = asMessageId(`user_${ humanSend.sendId }`);
    if (!this.controller.thread.value.messages.some(message => message.id === optimisticId)) {
      this.controller.appendMessage({
        id: optimisticId,
        kind: 'user',
        text: text.trim() || '(attached)',
        attachments: attachments.map(attachment => ({ id: attachment.id, name: attachment.name, size: attachment.size, kind: attachment.kind, fileRef: attachment.fileRef })),
        createdAt: humanSend.enqueuedAtMs,
        metadata: { inputProducerId: humanSend.sendId, sendId: humanSend.sendId } as unknown as UserMessage['metadata'],
      } satisfies UserMessage);
    }
    const optimisticText = text.trim() || '(attached)';
    const pendingIds = this.optimisticUserMessages.get(optimisticText) ?? [];
    if (!pendingIds.includes(optimisticId)) pendingIds.push(optimisticId);
    this.optimisticUserMessages.set(optimisticText, pendingIds);
    const hopOrigin = this.lastSendHopKeydownAt ?? this.lastSendHopControllerAt ?? performance.now();
    const started = performance.now();
    this.lastSendHopKeydownAt = undefined;
    this.lastSendHopControllerAt = undefined;
    const marks = { adapterStart: Math.max(0, started - hopOrigin), userBubblePushed: Math.max(0, performance.now() - hopOrigin), ipcSendIssued: Math.max(0, performance.now() - hopOrigin) };
    this.pendingSendHop = { threadId: this.controller.thread.value.id, marks, origin: hopOrigin, messageCount: this.ci.messages.value.length, route: 'injected' };
    try {
      await this.ci.injectMessage(text, resolved.length ? resolved : undefined, metadata, humanSend);
    } catch (error) {
      this.pendingSendHop = undefined;
      this.removeOptimisticHumanMessage(humanSend.sendId);
      throw error;
    }
  }

  private isQueuedSendCancelled(options?: SendOptions): boolean {
    if (!options?.queueId) return false;
    const queued = this.controller.queue.value.find(message => String(message.id) === options.queueId);
    return !queued || queued.cancelledByStop === true;
  }

  stop(): void { this.ci.stop(); this.flushPendingSendHop() }
  continueRun(): void { this.ci.continueRun() }
  newChat(): void {
    this.ci.newChat();
    this.controller.setBackendThreadId(this.ci.threadId.value ?? '');
    this.loadPersistentArtifacts(this.ci.threadId.value ?? '').catch(err =>
      console.warn('[PersonaAdapter] artifact load failed:', err));
    this.seen.clear();
    this.seenStatusReports?.clear();
    this.preExistingBackendIds.clear();
    this.firstSeenAt.clear();
    this.firstCompletedAt.clear();
    this.seenRunning.clear();
    this.lastMappedHash.clear();
    this.lastRawSignature.clear();
    this.workflowArtifacts.clear();
    this.workflowNames.clear();
    this.staticWorkflowArtifacts.clear();
  }

  dispose(): void {
    this.disposed = true;
    if (this.tabId) {
      window.dispatchEvent(new CustomEvent('sulla:chat-running', {
        detail: { tabId: this.tabId, running: false },
      }));
    }
    this.messageSyncScheduler.dispose();
    for (const stop of this.stopWatchers) stop();
    this.stopWatchers = [];
    this.firstSeenAt.clear();
    this.firstCompletedAt.clear();
    this.seenRunning.clear();
    this.lastMappedHash.clear();
    this.lastRawSignature.clear();
    this.workflowArtifacts.clear();
    this.workflowNames.clear();
    this.staticWorkflowArtifacts.clear();
    this.persistentArtifacts.clear();
    this.seen.clear();
    this.seenStatusReports?.clear();
    this.preExistingBackendIds.clear();
    this.ci.dispose();
  }

  // ─── Sync backend → controller ─────────────────────────────────────
  //
  // This runs on EVERY backend message-array mutation — i.e. every streamed
  // token and every tool-progress event during a run, not just once per
  // turn. It used to call mapBackendMessage() + JSON.stringify(mapped) on
  // every message in the thread on every single call, including messages
  // that hadn't changed at all. mapBackendMessage does real work per kind
  // (regex scans, array mapping) and JSON.stringify re-serializes the full
  // mapped object — for a streaming message that cost grows with the
  // message's own length, so cost-per-event scaled with total content
  // length and total events scaled with the same stream: an O(N) turn did
  // O(N^2) work. On a long tool-heavy turn that was enough to keep the
  // renderer's JS thread continuously busy and starve paint for minutes —
  // reported as "chat freezes, then every message dumps in at once the
  // instant I hit Stop" (Stop ends the event stream, the thread finally
  // gets a gap to paint). rawSignature() below is an O(1) fingerprint that
  // lets us skip all of that for messages nothing has actually changed on.
  //
  // scheduleSyncMessages() additionally caps how often the loop below can
  // run. The leading update is synchronous so visible progress never depends
  // on reaching an animation-frame boundary. During a continuous stream, a
  // short timer publishes the latest accumulated state at a bounded rate.
  /** Known outcome of each decision by id, so re-mapped cards keep their resolved state. */
  private readonly decisionStatus = new Map<string, import('@pkg/shared/decisions').DecisionRecord['status']>();
  private decisionAttentionMap?: Map<string, import('@pkg/shared/decisions').DecisionRecord['attention']>;
  private readonly decisionExpiry = new Map<string, number>();

  private get decisionAttention(): Map<string, import('@pkg/shared/decisions').DecisionRecord['attention']> {
    this.decisionAttentionMap ??= new Map();
    return this.decisionAttentionMap;
  }
  private settleKnownDecisions(): void {
    this.controller.removeDuplicateMessages();
    for (const message of this.controller.thread.value.messages) {
      if (message.kind === 'tool_question' && message.status === 'pending') {
        const status = this.questionStatus(message.questionId);
        if (status !== 'pending') this.controller.updateMessage<ToolQuestionMessage>(message.id, { status });
      } else if (message.kind === 'tool_approval' && message.decision === 'pending') {
        const decision = this.approvalDecision(message.approvalId);
        if (decision !== 'pending') this.controller.updateMessage<ToolApprovalMessage>(message.id, { decision });
      }
    }
  }

  /** A saved message keeps its own time: a restart replay or a stale first-seen cache must not restamp it. */
  private keepCreatedAt(backendId: string, existing: Message | undefined, mapped: Message): Message {
    const saved = existing?.createdAt;
    if (typeof saved !== 'number' || !Number.isFinite(saved) || saved <= 0 || saved === mapped.createdAt) return mapped;
    this.firstSeenAt?.set(backendId, saved);
    if (mapped.kind === 'thinking' || mapped.kind === 'streaming' || mapped.kind === 'interim') {
      const existingStartedAt = existing && 'startedAt' in existing
        && typeof existing.startedAt === 'number' && Number.isFinite(existing.startedAt) && existing.startedAt > 0
        ? existing.startedAt
        : undefined;
      return {
        ...mapped,
        createdAt: saved,
        startedAt: existingStartedAt !== undefined ? Math.min(existingStartedAt, saved) : saved,
      };
    }
    return { ...mapped, createdAt: saved };
  }

  /** A re-mapped card starts "pending"; never let that reopen one already resolved. */
  private keepResolution(existing: Message | undefined, mapped: Message): Message {
    if (existing?.kind === 'tool_question' && mapped.kind === 'tool_question' && existing.status !== 'pending') {
      return { ...mapped, status: existing.status, answers: existing.answers };
    }
    if (existing?.kind === 'tool_approval' && mapped.kind === 'tool_approval' && existing.decision !== 'pending') {
      return { ...mapped, decision: existing.decision };
    }

    return mapped;
  }

  private questionStatus(questionId: string | undefined): ToolQuestionMessage['status'] {
    const attention = questionId ? this.decisionAttention.get(questionId) : undefined;
    if (attention === 'dismissed') return 'timed_out';
    if (attention === 'answered') return 'answered';
    const status = questionId ? this.decisionStatus.get(questionId) : undefined;
    if (!status || status === 'pending' || status === 'deferred') return 'pending';

    return status === 'answered' ? 'answered' : 'timed_out';
  }

  private approvalDecision(approvalId: string | undefined): ToolApprovalMessage['decision'] {
    const attention = approvalId ? this.decisionAttention.get(approvalId) : undefined;
    if (attention === 'dismissed') return 'timed_out';
    const status = approvalId ? this.decisionStatus.get(approvalId) : undefined;
    if (!status || status === 'pending' || status === 'deferred') return 'pending';

    return status === 'approved' ? 'approved' : status === 'denied' ? 'denied' : 'timed_out';
  }

  private isUncompletedInFlightBubble(message: BackendMessage): boolean {
    return (message.kind === 'streaming' || message.kind === 'thinking')
      && (message as { _completed?: boolean })._completed !== true;
  }

  private seedPreExistingBackendMessages(): void {
    const backend = this.ci.messages.value;
    const controllerMessages = this.controller.thread.value.messages;
    const controllerIds = new Set(controllerMessages.map(message => String(message.id)));
    // The persona may outlive this adapter (for example, a system heartbeat can
    // finish while its chat view is being restored). Skip rows through the last
    // controller-backed history row, but reconcile a missing backend suffix: it
    // may contain completed replies from a run this renderer did not start.
    // Keeping backfill to the suffix also preserves order when rows are appended.
    // Empty is ambiguous at initial mount: ThreadDbRestore may still be loading
    // the controller history. Treat that snapshot as un-restored history instead
    // of replaying the persona's entire existing transcript into the controller.
    const controllerHistoryIsEmpty = controllerMessages.length === 0;
    const lastRestoredBackendIndex = controllerHistoryIsEmpty
      ? backend.length - 1
      : backend.findLastIndex(message => message?.id && controllerIds.has(String(message.id)));
    let hasUncompletedInFlight = false;
    let hasUnrepresentedBackendMessage = false;
    for (let index = 0; index < backend.length; index++) {
      const message = backend[index];
      if (!message?.id) continue;
      if (this.isUncompletedInFlightBubble(message)) {
        hasUncompletedInFlight = true;
        continue;
      }

      const representedByController = controllerIds.has(String(message.id));
      const withinRestoredHistoryPrefix = controllerHistoryIsEmpty ||
        (lastRestoredBackendIndex >= 0 && index <= lastRestoredBackendIndex);
      if (!representedByController && !withinRestoredHistoryPrefix) {
        // A first seed can run before async history restore. If this row was
        // optimistically seeded while the controller was empty, let the settled
        // restore pass reconsider it against the now-known history boundary.
        this.seen.delete(message.id);
        this.preExistingBackendIds.delete(message.id);
        this.lastRawSignature.delete(message.id);
        hasUnrepresentedBackendMessage = true;
        continue;
      }

      // Live sync owns the fingerprint once it has seen this row. Re-seeding
      // must not freeze an unsynced completion/tool-status delta behind the
      // unchanged-signature fast path in syncMessages().
      if (!this.seen.has(message.id)) {
        this.seen.add(message.id);
        this.preExistingBackendIds.add(message.id);
        this.lastRawSignature.set(message.id, this.rawSignature(message));
      }
    }
    if (hasUncompletedInFlight || hasUnrepresentedBackendMessage) {
      this.syncMessages();
    }
  }

  private syncMessages(): void {
    this.reconcileOptimisticUserMessages();
    const backend = this.ci.messages.value;
    let transcript = this.controller.thread.value.messages;
    const indexById = new Map<string, number>();
    const indexByProducer = new Map<string, number>();
    const indexByProducerAttempt = new Map<string, number>();
    const logicalIndex = new TranscriptLogicalIdentityIndex();
    transcript.forEach((message, index) => indexById.set(message.id, index));
    this.indexProducerRows(transcript, indexByProducer, indexByProducerAttempt);
    logicalIndex.rebuild(transcript);
    let supersessionSeen = false;
    const liveIds = new Set(backend.filter(message => message?.id).map(message => message.id));
    for (const id of this.seen) if (!liveIds.has(id)) this.seen.delete(id);
    if (this.seenStatusReports) for (const id of this.seenStatusReports) if (!liveIds.has(id)) this.seenStatusReports.delete(id);
    if (this.preExistingBackendIds) {
      for (const id of this.preExistingBackendIds) if (!liveIds.has(id)) this.preExistingBackendIds.delete(id);
    }
    for (const map of [this.lastRawSignature, this.lastMappedHash, this.firstSeenAt, this.firstCompletedAt]) {
      for (const id of map.keys()) if (!liveIds.has(id)) map.delete(id);
    }
    for (const id of this.seenRunning) if (!liveIds.has(id)) this.seenRunning.delete(id);
    for (const b of backend) {
      if (!b?.id) continue;
      if (b.readinessCleared) {
        if (this.controller.messages.value.some(message => message.id === b.id)) {
          const previousTranscript = transcript;
          this.controller.removeMessage(asMessageId(b.id));
          this.controller.persistThread();
          transcript = this.controller.thread.value.messages;
          this.remapTranscriptIndexes(previousTranscript, transcript, indexById, indexByProducer, indexByProducerAttempt);
          logicalIndex.rebuild(transcript);
        }
        this.preExistingBackendIds?.delete(b.id);
        this.seen.add(b.id);
        continue;
      }

      const rawSig = this.rawSignature(b);
      if (this.seen.has(b.id) && this.lastRawSignature.get(b.id) === rawSig) continue;
      this.lastRawSignature.set(b.id, rawSig);

      const producerMessage = b as ProducerAwareBackendMessage;
      if (producerMessage.superseded !== true && producerMessage.producer &&
        this.controller.isProducerAttemptSuperseded(producerMessage.producer)) {
        // A late packet from an attempt retired before this renderer mounted is audit-only.
        this.preExistingBackendIds?.delete(b.id);
        this.seen.add(b.id);
        continue;
      }
      if (producerMessage.superseded === true && producerMessage.producer && producerMessage.supersededBy) {
        this.controller.supersedeProducerAttempt(producerMessage.producer, producerMessage.supersededBy);
        supersessionSeen = true;
        transcript = this.controller.thread.value.messages;
        this.indexProducerRows(transcript, indexByProducer, indexByProducerAttempt);
        logicalIndex.rebuild(transcript);
        if (producerMessage.supersessionMarker === true) {
          if (this.controller.isProducerAttemptSuperseded(producerMessage.producer)) {
            this.preExistingBackendIds?.delete(b.id);
            this.seen.add(b.id);
            continue;
          }
        }
      }

      const mapped = this.mapBackendMessage(b);
      if (mapped && mapped.kind !== 'sulla' && mapped.kind !== 'streaming' && b.modelStatus) mapped.by = { agent: this.controller.thread.value.agentId ?? undefined, model: b.modelStatus.model, modelStatus: b.modelStatus };
      // A null mapping means the message is represented elsewhere (e.g. in the
      // artifact sidebar) and should not produce a transcript entry.
      if (!mapped) {
        // Track as seen anyway so we don't repeatedly re-process it.
        this.preExistingBackendIds?.delete(b.id);
        this.seen.add(b.id);
        continue;
      }
      // Also update when the message was restored from the local save: appending
      // it again would create a duplicate card that updates can never reach.
      // Producer rows use the stable logical key, even if a restored copy has
      // an older row id from before a provider retry changed its attempt id.
      // Decision cards, file/pane refs, user sends and tool runs also match by
      // logical identity so legacy `ws_tool_*` rows update in place without duplicates.
      const producerKey = mapped.producer ? this.producerKey(mapped.producer) : undefined;
      const producerAttemptKey = mapped.producer ? this.producerAttemptKey(mapped.producer) : undefined;
      const byIdIndex = indexById.get(mapped.id);
      const byIdMessage = byIdIndex === undefined ? undefined : transcript[byIdIndex];
      const existingIndex = mapped.producer
        ? (mapped.superseded === true
          ? byIdIndex ?? (producerAttemptKey ? indexByProducerAttempt.get(producerAttemptKey) : undefined)
          : (byIdMessage?.superseded === true ? undefined : byIdIndex) ?? (producerKey ? indexByProducer.get(producerKey) : undefined))
        : byIdIndex ?? logicalIndex.lookup(mapped, b.toolCard?.toolRunId);
      const existing = existingIndex === undefined ? undefined : transcript[existingIndex];
      const wasPreExisting = this.preExistingBackendIds?.has(b.id) === true;
      if (existing || (this.seen.has(b.id) && !wasPreExisting)) {
        this.preExistingBackendIds?.delete(b.id);
        this.seen.add(b.id);
        const existingId = existing?.id ?? mapped.id;
        const update = this.keepResolution(existing, this.keepCreatedAt(b.id, existing, mapped));
        if (existing) {
          const nextMessage = { ...existing, ...update, id: existingId } as Message;
          if (this.sameProjectedMessage(existing, nextMessage)) {
            if (existingIndex !== undefined) indexById.set(mapped.id, existingIndex);
            continue;
          }
        }
        this.controller.updateMessage(existingId, { ...update, id: existingId } as Partial<Message>, existingIndex);
        if (existingIndex !== undefined) {
          transcript = this.controller.thread.value.messages;
          this.updateProducerRowIndex(existing, transcript[existingIndex], existingIndex, indexByProducer, indexByProducerAttempt);
          logicalIndex.update(existing, transcript[existingIndex], existingIndex);
          indexById.set(mapped.id, existingIndex);
        }
      } else {
        this.preExistingBackendIds?.delete(b.id);
        this.seen.add(b.id);
        const previousTranscript = transcript;
        if (mapped.producer && mapped.superseded !== true) this.controller.appendMessageAtProducerPosition(mapped);
        else this.controller.appendMessage(mapped);
        transcript = this.controller.thread.value.messages;
        this.remapTranscriptIndexes(previousTranscript, transcript, indexById, indexByProducer, indexByProducerAttempt);
        logicalIndex.rebuild(transcript);
        const index = transcript.findIndex(message => message.id === mapped.id);
        if (index >= 0) {
          indexById.set(mapped.id, index);
        }
      }
    }
    this.applyPendingA2aStatuses();
    if (supersessionSeen) this.controller.persistThread();
  }

  private applyPendingA2aStatuses(): void {
    if (!this.pendingA2aStatuses.size) return;
    const markup = new A2aCardMarkup();
    for (const message of this.controller.thread.value.messages) {
      if (message.kind !== 'sulla' && message.kind !== 'streaming') continue;
      if (!message.text.includes('⟦SULLA_A2A:')) continue;
      let text = message.text;
      for (const status of this.pendingA2aStatuses.values()) text = markup.updateStatus(text, status);
      if (text !== message.text) this.controller.updateMessage(message.id, { text } as any);
    }
  }

  private async acknowledgeAndHydrateAgentTab(contractId: string, threadId: string): Promise<void> {
    try {
      const [snapshot] = await Promise.all([
        ipcRenderer.invoke('agent-tab:ready', { contractId, threadId }),
        this.supportOptions.awaitRestoreReady?.().catch(() => undefined),
      ]);
      if (this.disposed) return;
      const rawMessages: readonly AgentTabSnapshotMessage[] = Array.isArray(snapshot?.messages)
        ? snapshot.messages
        : [];
      if (rawMessages.length === 0) return;

      const existingIds = new Set(this.controller.thread.value.messages.map(message => String(message.id)));
      const existingSignatures = new Set(this.controller.thread.value.messages.map((message) => {
        const text = message.kind === 'user' || message.kind === 'sulla' ? message.text : '';
        return `${ message.kind }|${ text }`;
      }));
      let appended = false;
      rawMessages.forEach((raw, index) => {
        if (raw?.metadata?._synthetic === true || (raw.role !== 'user' && raw.role !== 'assistant')) return;
        const text = snapshotContentToString(raw.content);
        if (!text.trim()) return;
        const kind = raw.role === 'user' ? 'user' : 'sulla';
        const id = asMessageId(String(raw.id || CloudSyncMessageId.agentTabSnapshotId(contractId, index)));
        const signature = `${ kind }|${ text }`;
        if (existingIds.has(String(id)) || existingSignatures.has(signature)) return;
        existingIds.add(String(id));
        existingSignatures.add(signature);
        const createdAt = this.parseSnapshotTimestamp(raw.timestamp ?? raw.createdAt);
        if (kind === 'user') {
          this.controller.appendMessage({ id, kind, text, createdAt } satisfies UserMessage);
        } else {
          this.controller.appendMessage({
            id,
            kind,
            text,
            createdAt,
          } satisfies SullaMessage);
        }
        appended = true;
      });
      if (appended) this.controller.persistThread();
    } catch (error) {
      console.warn('[PersonaAdapter] Agent-tab readiness acknowledgement failed:', error);
    }
  }

  private parseSnapshotTimestamp(raw: unknown): number {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed) {
        const parsed = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
    return Date.now();
  }

  /**
   * O(1) fingerprint (primitive reads / string lengths) of the backend
   * fields that can change what mapBackendMessage() produces for a given
   * message. Deliberately avoids serializing `content` itself — only its
   * length — since content is the field that grows every streamed token.
   * Must cover every backend field MessageDispatcher mutates in place after
   * a message's first push (verified against MessageDispatcher.ts): content,
   * `_completed`, toolCard.status/output/error, subAgentActivity.*, and
   * workflowNode.status/output/error/nodeIndex/totalNodes. replyStreamId is
   * included because the completed reply projection also depends on it. Graph-running
   * transitions invalidate only streaming/thinking messages explicitly.
   * Other kinds (patch, citation, tool_approval, tool_question, channel,
   * proactive, html, workflow_document) are pushed once and never mutated,
   * so kind|role|contentLen already makes their signature stable.
   */
  private rawSignature(b: BackendMessage): string {
    const producerMessage = b as ProducerAwareBackendMessage;
    const contentLen = typeof b.content === 'string' ? b.content.length : -1;
    const completed = (b as any)._completed === true ? 1 : 0;
    const tool = b.toolCard
      ? `${ b.toolCard.status }|${ b.toolCard.output?.length ?? -1 }|${ b.toolCard.error ?? '' }`
      : '';
    const subAgent = b.subAgentActivity
      ? `${ b.subAgentActivity.status }|${ b.subAgentActivity.thinkingLines.length }|${ b.subAgentActivity.output?.length ?? -1 }|${ b.subAgentActivity.error ?? '' }`
      : '';
    const wfNode = b.workflowNode
      ? `${ b.workflowNode.status }|${ b.workflowNode.output?.length ?? -1 }|${ b.workflowNode.error ?? '' }|${ b.workflowNode.nodeIndex }|${ b.workflowNode.totalNodes }`
      : '';
    const fileReferences = Array.isArray(b.fileReferences) ? b.fileReferences.map((item:any) => `${ item.fileId }:${ item.versionId }`).join(',') : '';
    const remoteA2a = b.metadata?.remoteA2a;
    const remoteA2aSignature = remoteA2a ? JSON.stringify([
      remoteA2a.cloudMessageId, remoteA2a.body.length, remoteA2a.sender.registrationId,
      remoteA2a.sender.ownerDisplayName, remoteA2a.sender.displayName,
      remoteA2a.sender.deviceId, remoteA2a.sender.deviceLabel,
    ]) : '';
    const remoteA2aStop = b.metadata?.remoteA2aStop;
    const remoteA2aStopSignature = remoteA2aStop ? JSON.stringify([
      remoteA2aStop.cloudMessageId, remoteA2aStop.maxHops,
    ]) : '';
    return `${ b.kind ?? '' }|${ b.role }|${ contentLen }|${ completed }|${ b.terminalRunError === true }|${ b.decisionFollowUpId ?? '' }|${ b.reportingActivity ?? '' }|${ b.chatToolActivity ?? '' }|${ b.agentReporting ?? '' }|${ b.replyDisposition ?? '' }|${ tool }|${ subAgent }|${ wfNode }|${ fileReferences }|${ JSON.stringify(b.modelStatus ?? null) }|${ JSON.stringify(b.replyAttribution ?? null) }|${ b.replyStreamId ?? '' }|${ JSON.stringify(producerMessage.producer ?? null) }|${ producerMessage.superseded === true }|${ JSON.stringify(producerMessage.supersededBy ?? null) }|${ producerMessage.supersessionMarker === true }|${ b.inlineFileReference ? JSON.stringify(b.inlineFileReference) : '' }|${ remoteA2aSignature }|${ remoteA2aStopSignature }`;
  }

  private sameProjectedMessage(left: Message, right: Message): boolean {
    return this.sameProjectedValue(left, right);
  }

  private sameProjectedValue(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      return left.every((value, index) => this.sameProjectedValue(value, right[index]));
    }
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    for (const key of Object.keys(leftRecord)) {
      const leftValue = leftRecord[key];
      const rightValue = rightRecord[key];
      if (leftValue === undefined && rightValue === undefined) continue;
      if (!this.sameProjectedValue(leftValue, rightValue)) return false;
    }
    for (const key of Object.keys(rightRecord)) {
      if (Object.hasOwn(leftRecord, key)) continue;
      if (rightRecord[key] !== undefined) return false;
    }
    return true;
  }

  private producerKey(producer: ProducerIdentity): string {
    return `${ producer.replyId }\0${ producer.segment }`;
  }

  private producerAttemptKey(producer: ProducerIdentity): string {
    return `${ producer.producerKind }\0${ producer.runId }\0${ producer.replyId }\0${ producer.attempt }\0${ producer.streamId }\0${ producer.segment }`;
  }

  private updateProducerRowIndex(
    previous: Message | undefined,
    updated: Message | undefined,
    index: number,
    indexByProducer: Map<string, number>,
    indexByProducerAttempt: Map<string, number>,
  ): void {
    if (previous?.producer) {
      const previousAttemptKey = this.producerAttemptKey(previous.producer);
      if (indexByProducerAttempt.get(previousAttemptKey) === index) indexByProducerAttempt.delete(previousAttemptKey);
      if (previous.superseded !== true) {
        const previousKey = this.producerKey(previous.producer);
        if (indexByProducer.get(previousKey) === index) indexByProducer.delete(previousKey);
      }
    }
    if (updated?.producer) {
      indexByProducerAttempt.set(this.producerAttemptKey(updated.producer), index);
      if (updated.superseded !== true) indexByProducer.set(this.producerKey(updated.producer), index);
    }
  }

  private indexProducerRows(
    transcript: readonly Message[],
    indexByProducer: Map<string, number>,
    indexByProducerAttempt: Map<string, number>,
  ): void {
    indexByProducer.clear();
    indexByProducerAttempt.clear();
    transcript.forEach((message, index) => {
      if (!message.producer) return;
      indexByProducerAttempt.set(this.producerAttemptKey(message.producer), index);
      if (message.superseded !== true) indexByProducer.set(this.producerKey(message.producer), index);
    });
  }

  private remapTranscriptIndexes(
    previousTranscript: readonly Message[],
    transcript: readonly Message[],
    indexById: Map<string, number>,
    indexByProducer: Map<string, number>,
    indexByProducerAttempt: Map<string, number>,
  ): void {
    const indexByMessageId = new Map(transcript.map((message, index) => [message.id, index]));
    for (const [id, previousIndex] of indexById) {
      const messageId = previousTranscript[previousIndex]?.id;
      const index = messageId === undefined ? undefined : indexByMessageId.get(messageId);
      if (index === undefined) indexById.delete(id);
      else indexById.set(id, index);
    }
    this.indexProducerRows(transcript, indexByProducer, indexByProducerAttempt);
  }

  private syncRunState(running: boolean): void {
    const phase = this.controller.runState.value.phase;
    if (running && (phase === 'idle' || phase === 'paused' || phase === 'error')) {
      this.controller.transitionRun({
        type:      'think',
        messageId: newMessageId(),
      });
    }
    if (!running && phase !== 'idle' && phase !== 'paused' && phase !== 'error') {
      // Backend stopped working — collapse back to rest.
      this.controller.transitionRun({ type: 'idle' });
    }
  }

  // ─── Mapping ───────────────────────────────────────────────────────
  /** Created on first use so prototype-built adapters (no constructor run) still project. */
  private get backendMessageProjector(): BackendMessageProjector {
    this.projectorInstance ??= new BackendMessageProjector();

    return this.projectorInstance;
  }

  private mapBackendMessage(b: BackendMessage): Message | null {
    if (b.kind === 'status_report') {
      this.seenStatusReports ??= new Set<string>();
      if (!this.seenStatusReports.has(b.id)) {
        this.seenStatusReports.add(b.id);
        const next = b.clearStatusReport ? null : ((b.content ?? '').trim() || null);
        this.controller.setStatusReport(next);
      }
      return null;
    }

    const projected = this.backendMessageProjector.project(b, {
      graphRunning: this.ci?.graphRunning?.value ?? false,
      stableCreatedAt: (backendId, createdAt) => this.stableCreatedAt(backendId, createdAt),
      userText: (text, identity) => this.voiceTranscriptTagger.userText(text, identity),
      approvalDecision: approvalId => this.approvalDecision(approvalId),
      questionStatus: questionId => this.questionStatus(questionId),
      decisionExpiry: this.decisionExpiry,
    });
    if (projected.handled) {
      if (projected.message?.kind === 'user' && (b.metadata?.inputProducerId || b.metadata?.sendId)) {
        const existingMeta = projected.message.metadata as { inputProducerId?: string; sendId?: string } | undefined;
        if (!existingMeta?.inputProducerId && !existingMeta?.sendId) {
          return {
            ...projected.message,
            metadata: {
              ...projected.message.metadata,
              ...(b.metadata.inputProducerId ? { inputProducerId: b.metadata.inputProducerId } : {}),
              ...(b.metadata.sendId ? { sendId: b.metadata.sendId } : {}),
            } as unknown as UserMessage['metadata'],
          };
        }
      }
      return projected.message;
    }

    const id = asMessageId(b.id);
    const createdAt = this.stableCreatedAt(b.id, b.createdAt);

    if (b.kind === 'a2a_delivery_status' && b.a2aDeliveryStatus) {
      this.pendingA2aStatuses.set(b.a2aDeliveryStatus.messageId, b.a2aDeliveryStatus);
      while (this.pendingA2aStatuses.size > 500) this.pendingA2aStatuses.delete(this.pendingA2aStatuses.keys().next().value!);
      this.applyPendingA2aStatuses();
      return null;
    }

    // Workflow node events drive a workflow artifact in the sidebar — they
    // should NOT appear as transcript messages.
    if (b.kind === 'workflow_node' && b.workflowNode) {
      // Only re-apply when the node payload actually changed, to avoid a
      // reactivity storm on unrelated message-list mutations.
      const hash = stableHash(b.workflowNode);
      if (this.lastMappedHash.get(b.id) !== hash) {
        this.lastMappedHash.set(b.id, hash);
        this.applyWorkflowNode(b.workflowNode);
      }
      return null;
    }

    // Workflow document — `workflow/display` tool published a routine for
    // the artifact sidebar. Open-or-update a workflow artifact with the
    // routine shape (no field mapping). Artifact is deduped by name so
    // re-emits for the same slug update the same sidebar card in place.
    // Returns null: this message is a sidebar signal, not a transcript
    // entry.
    if (b.kind === 'workflow_document' && b.workflowDocument) {
      this.applyWorkflowDocument(b.workflowDocument);
      return null;
    }

    // Retained for DecisionEntryPointContract registry parity with BackendMessageProjector.
    if (b.kind === 'tool_approval' && b.toolApproval) {
      return {
        id,
        kind:       'tool_approval',
        createdAt,
        reason:     b.toolApproval.reason,
        command:    b.toolApproval.command,
        title:      b.toolApproval.title,
        expiresAt:  b.toolApproval.expiresAt,
        decision:   this.approvalDecision(b.toolApproval.approvalId),
        approvalId: b.toolApproval.approvalId,
        origin:     b.toolApproval.origin,
      } satisfies ToolApprovalMessage;
    }

    if (b.kind === 'tool_question' && b.toolQuestion) {
      return {
        id,
        kind:       'tool_question',
        createdAt,
        questionId: b.toolQuestion.questionId,
        questions:  b.toolQuestion.questions,
        status:     this.questionStatus(b.toolQuestion.questionId),
        expiresAt:  this.decisionExpiry.get(b.toolQuestion.questionId),
      } satisfies ToolQuestionMessage;
    }

    // <workflow-artifact id="slug" name="..."> on a completed streaming bubble
    // opens in the artifact sidebar and suppresses inline transcript rendering.
    if (b.kind === 'streaming') {
      const completed = (b as any)._completed === true || !this.ci.graphRunning.value;
      if (completed) {
        const raw = b.content ?? '';
        const wfMatch = /^\s*<workflow-artifact\b([^>]*?)\/?\s*>\s*(?:<\/workflow-artifact>)?\s*$/i.exec(raw);
        if (wfMatch) {
          const attrs = wfMatch[1];
          const idAttr = /\bid="([^"]*)"/.exec(attrs);
          const nameAttr = /\bname="([^"]*)"/.exec(attrs);
          const wfId = idAttr?.[1] ?? '';
          const wfName = nameAttr?.[1] ?? 'Workflow';
          if (wfId) {
            (async() => {
              try {
                const definition = await ipcRenderer.invoke('workflow-db-get', wfId) as Record<string, unknown> | null;
                if (!definition) return;
                const nodes = (definition.nodes ?? []) as WorkflowPayload['nodes'];
                const edges = (definition.edges ?? []) as WorkflowPayload['edges'];
                const payload: WorkflowPayload = {
                  id:   wfId,
                  name: wfName || String(definition.name ?? wfId),
                  nodes,
                  edges,
                };
                this.ensureWorkflowArtifact(b.id, payload, wfName || String(definition.name ?? wfId), createdAt);
              } catch (err) {
                console.warn('[PersonaAdapter] workflow-artifact IPC fetch failed:', err);
              }
            })();
            return null;
          }
        }
      }
    }

    return null;
  }

  // ─── Stable timestamps ────────────────────────────────────────────
  private stableCreatedAt(backendId: string, createdAt?: number): number {
    const existing = this.firstSeenAt?.get(backendId);
    if (existing !== undefined) return existing;
    const now = Date.now();
    let at: number;
    if (typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0) {
      at = createdAt;
    } else {
      // Older backend, user-turn, thinking-group, and system IDs embed their creation time.
      const match = /^(?:thinking-group:|user_|sys_)?(\d{13})_/.exec(backendId);
      const fromId = match ? Number(match[1]) : NaN;
      at = Number.isFinite(fromId) && fromId >= 1_500_000_000_000 && fromId <= now + 60_000 ? fromId : now;
    }
    this.firstSeenAt?.set(backendId, at);
    return at;
  }

  // ─── Workflow artifact driver ─────────────────────────────────────
  private applyWorkflowNode(node: NonNullable<BackendMessage['workflowNode']>): void {
    const runId = node.workflowRunId;

    // Find-or-reopen the artifact for this run. `openArtifact` on the
    // controller reuses an existing artifact with matching kind + name,
    // or creates a new one if the previous was closed. We include a
    // short slice of `runId` so two concurrent runs whose first node
    // shares a label don't collide into the same artifact.
    let name = this.workflowNames.get(runId);
    if (!name) {
      const label = node.nodeLabel || 'run';
      const tag = runId ? ` · ${ String(runId).slice(0, 6) }` : '';
      name = `Workflow • ${ label }${ tag }`;
      this.workflowNames.set(runId, name);
    }

    const artifactId = this.controller.openArtifact('workflow', {
      name,
      payload: this.initialWorkflowPayload(runId),
      status:  'working',
    });
    this.workflowArtifacts.set(runId, artifactId);

    // Merge this node event into the existing payload.
    const current = this.controller.artifacts.value.list.find(a => a.id === artifactId);
    const prev = (current?.payload as WorkflowPayload | undefined) ?? this.initialWorkflowPayload(runId);
    const nextPayload = this.mergeWorkflowNode(prev, node);
    const nextStatus = this.deriveWorkflowStatus(nextPayload.nodes);

    this.controller.updateArtifact(artifactId, {
      payload: nextPayload,
      status:  nextStatus,
    });
  }

  private initialWorkflowPayload(runId: string): WorkflowPayload {
    return { nodes: [], edges: [], workflowRunId: runId };
  }

  /**
   * Open or update a workflow artifact from a `workflow_document` payload
   * (the routine YAML itself). Keyed by slug — re-emits for the same
   * workflow update the same sidebar card in place, so the user watches
   * the routine take shape while the agent edits it.
   *
   * Preserves any `runtimeState` already on existing nodes/edges, so an
   * in-flight execution artifact doesn't lose its coloring when the
   * agent publishes an authoring snapshot for the same workflow.
   */
  private applyWorkflowDocument(doc: NonNullable<BackendMessage['workflowDocument']>): void {
    const name = `Workflow • ${ doc.name || doc.slug }`;
    const artifactId = this.controller.openArtifact('workflow', {
      name,
      payload: { nodes: [], edges: [] } satisfies WorkflowPayload,
      status:  'viewing',
    });
    this.workflowArtifacts.set(`authoring-${ doc.slug }`, artifactId);

    const current = this.controller.artifacts.value.list.find(a => a.id === artifactId);
    const prev = current?.payload as WorkflowPayload | undefined;
    const prevNodeState = new Map<string, WorkflowNode['runtimeState']>();
    const prevEdgeState = new Map<string, WorkflowEdge['runtimeState']>();
    if (prev) {
      for (const n of prev.nodes) {
        if (n.runtimeState) prevNodeState.set(n.id, n.runtimeState);
      }
      for (const e of prev.edges) {
        if (e.runtimeState) prevEdgeState.set(e.id, e.runtimeState);
      }
    }

    const nextPayload: WorkflowPayload = {
      id:          doc.id,
      name:        doc.name,
      description: doc.description,
      _status:     doc._status,
      viewport:    doc.viewport,
      nodes:       doc.nodes.map(n => ({
        id:           n.id,
        type:         n.type,
        position:     n.position,
        data:         n.data,
        runtimeState: prevNodeState.get(n.id),
      })),
      edges: doc.edges.map(e => ({
        id:           e.id,
        source:       e.source,
        target:       e.target,
        sourceHandle: e.sourceHandle,
        targetHandle: e.targetHandle,
        label:        e.label,
        animated:     e.animated,
        runtimeState: prevEdgeState.get(e.id),
      })),
      workflowRunId: prev?.workflowRunId,
      activeNodeId:  prev?.activeNodeId,
    };

    this.controller.updateArtifact(artifactId, {
      payload: nextPayload,
      status:  'viewing',
    });
  }

  private mergeWorkflowNode(
    prev: WorkflowPayload,
    node: NonNullable<BackendMessage['workflowNode']>,
  ): WorkflowPayload {
    const runtimeState = mapWorkflowNodeState(node.status);

    // Execution events don't carry editor coordinates — the backend
    // only knows the linear firing order. Auto-layout in a two-row grid
    // when the node was NOT already present in the artifact from a
    // prior authoring emit. If the artifact was seeded with routine
    // coordinates (workflow/display), the existing position is
    // preserved and only the runtimeState overlay is updated.
    const existingIdx = prev.nodes.findIndex(n => n.id === node.nodeId);

    let incoming: WorkflowNode;
    if (existingIdx >= 0) {
      incoming = {
        ...prev.nodes[existingIdx],
        runtimeState,
        nodeIndex: node.nodeIndex,
      };
    } else {
      incoming = {
        id:       node.nodeId,
        type:     'workflow',
        position: {
          x: 20 + node.nodeIndex * 220,
          y: 60 + (node.nodeIndex % 2) * 110,
        },
        data: {
          subtype:  `#${ node.nodeIndex + 1 }`,
          category: 'runtime',
          label:    node.nodeLabel || `Node ${ node.nodeIndex + 1 }`,
        },
        runtimeState,
        nodeIndex: node.nodeIndex,
      };
    }

    const nodes = existingIdx >= 0
      ? prev.nodes.map((n, i) => (i === existingIdx ? incoming : n))
      : [...prev.nodes, incoming];

    // Add an edge from the previous (by nodeIndex) node to this one.
    let edges = prev.edges;
    if (node.nodeIndex > 0) {
      const from = nodes.find(n => (n.nodeIndex ?? -1) === node.nodeIndex - 1);
      if (from && from.id !== incoming.id) {
        const edgeRuntime: 'active' | 'done' | 'idle' =
          runtimeState === 'done' ? 'done' : runtimeState === 'active' ? 'active' : 'idle';
        const existingEdge = edges.find(e => e.source === from.id && e.target === incoming.id);
        if (!existingEdge) {
          edges = [...edges, {
            id:           `${ from.id }__${ incoming.id }`,
            source:       from.id,
            target:       incoming.id,
            runtimeState: edgeRuntime,
          }];
        } else {
          // Refresh edge state to reflect node progression.
          edges = edges.map(e =>
            (e.source === from.id && e.target === incoming.id)
              ? { ...e, runtimeState: runtimeState === 'done' ? 'done' : runtimeState === 'active' ? 'active' : (e.runtimeState ?? 'idle') }
              : e,
          );
        }
      }
    }

    const activeNodeId = runtimeState === 'active' ? incoming.id : prev.activeNodeId;

    return {
      ...prev,
      nodes,
      edges,
      activeNodeId,
    };
  }

  private deriveWorkflowStatus(nodes: WorkflowNode[]): ArtifactStatus {
    if (nodes.length === 0) return 'working';
    if (nodes.some(n => n.runtimeState === 'error')) return 'error';
    if (nodes.every(n => n.runtimeState === 'done')) return 'done';
    return 'working';
  }

  // ─── Static workflow artifact driver (text-response driven) ──────
  private ensureWorkflowArtifact(
    backendId: string,
    payload: WorkflowPayload,
    name: string,
    createdAt: number,
  ): ArtifactId {
    const existing = this.staticWorkflowArtifacts.get(backendId);
    if (existing) {
      this.controller.updateArtifact(existing, { payload, status: 'done' });
      return existing;
    }
    const artifactName = name || `Workflow — ${ shortStamp(createdAt) }`;
    const artifactId = this.controller.openArtifact('workflow', {
      name:   artifactName,
      payload,
      status: 'done',
    });
    this.staticWorkflowArtifacts.set(backendId, artifactId);
    return artifactId;
  }

  private async loadPersistentArtifacts(threadId: string): Promise<void> {
    if (!threadId) return;
    const records = await ipcRenderer.invoke('chat-artifacts:list', { threadId }) as ChatArtifactRecord[] | null;
    // null: database not reachable yet. Keep what is shown; `database:available` reloads.
    if (!records || threadId !== this.ci.threadId.value) return;
    this.persistentArtifacts = new Set(records.map(record => record.id));
    this.controller.syncPersistentArtifacts(records.map(record => this.mapPersistentArtifact(record)));
  }

  private applyPersistentArtifact(record: ChatArtifactRecord, focus: boolean): void {
    const id = asArtifactId(record.id);
    if (record.isDeleted || !record.isOpen) {
      this.persistentArtifacts.delete(record.id);
      this.controller.removeSyncedArtifact(id);
      return;
    }
    this.persistentArtifacts.add(record.id);
    this.controller.syncArtifact(this.mapPersistentArtifact(record), focus);
  }

  private mapPersistentArtifact(record: ChatArtifactRecord): Artifact {
    let payload: Artifact['payload'];

    if (record.kind === 'markdown') {
      payload = { markdown: record.content };
    } else if (record.kind === 'html') {
      payload = { html: record.content };
    } else {
      payload = {
        path:     record.path || record.name,
        language: record.language || 'text',
        lines:    record.content.split('\n').map((line, index) => ({
          n: index + 1,
          text: escapeHtml(line),
          op: 'context' as const,
        })),
      };
    }

    return {
      id:         asArtifactId(record.id),
      kind:       record.kind,
      name:       record.name,
      status:     record.status,
      createdAt:  Date.parse(record.createdAt),
      updatedAt:  Date.parse(record.updatedAt),
      persistent: true,
      threadId:   record.threadId,
      version:    record.version,
      filesFileId: record.filesFileId,
      filesVersionId: record.filesVersionId,
      filesPath: record.filesPath,
      filesRegistrationStatus: record.filesRegistrationStatus,
      filesRegistrationError: record.filesRegistrationError,
      payload,
    };
  }
}

// ─── helpers ─────────────────────────────────────────────────────────
function snapshotContentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: string; text: string } =>
      !!part && typeof part === 'object' && (part as any).type === 'text' && typeof (part as any).text === 'string')
    .map(part => part.text)
    .join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function fileToAttachmentInput(file: File): Promise<{ mediaType: string; base64: string }> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return { mediaType: file.type || 'application/octet-stream', base64: btoa(binary) };
}

async function filesReferenceToAttachmentInput(file:{ fileId:string; versionId:string; mime:string }):Promise<{ mediaType:string; base64:string }> {
  const result = await ipcRenderer.invoke('files-ui:reference-content', { fileId: file.fileId, versionId: file.versionId }) as { mime:string; data:Uint8Array };
  const bytes = new Uint8Array(result.data); let binary = '';
  for (let index = 0; index < bytes.byteLength; index++) binary += String.fromCharCode(bytes[index]);
  return { mediaType: result.mime || file.mime, base64: btoa(binary) };
}

function mapWorkflowNodeState(
  status: 'running' | 'completed' | 'failed' | 'waiting',
): WorkflowRuntimeState {
  switch (status) {
  case 'running': return 'active';
  case 'completed': return 'done';
  case 'failed': return 'error';
  case 'waiting': return 'idle';
  default: return 'idle';
  }
}

function shortStamp(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${ hh }:${ mm }:${ ss }`;
}

/** Deterministic JSON.stringify — safe for plain Message objects. */
function stableHash(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    // Circular or non-serializable — fall back to a random-ish string so we
    // always trigger an update rather than silently dropping one.
    return String(Math.random());
  }
}
