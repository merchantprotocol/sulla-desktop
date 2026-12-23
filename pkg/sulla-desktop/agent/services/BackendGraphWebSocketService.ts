// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// BackendGraphWebSocketService.ts
// Main-process agent dispatcher: routes messages on the sulla-desktop and
// heartbeat channels to the default agent via GraphRegistry.
import { randomUUID } from 'node:crypto';
import { toolRegistry } from '@pkg/agent/tools/registry';
import { effectiveAgentRunLocation } from '@pkg/backend/sullaRuntime/state';
import { SUPPORT_TOOL_NAMES } from '@pkg/agent/tools/support/manifests';
import { DeferredStallInput } from '../app/Services/DeferredStallInput';
import { CompletionKey } from '../app/Services/CompletionKey';
import { InputProducerId } from '../types/InputProducerId';
import { DelegatedCompletionHandoff } from '../app/Services/DelegatedCompletionHandoff';
import { acquireWhenReady, executeWithContainerLifecycleRecovery } from './ContainerLifecycleRecovery';
import { AmbientAgentScope } from './AmbientAgentScope';
import { applyThreadAgentRoute, resolveDefaultRouteAgent, SULLA_DESKTOP_CHANNEL_ID, type RoutableAgent } from './ChatAgentRouting';
import { LocalA2aAgentIdentity } from './LocalA2aAgentIdentity';
import { A2aVisibleThreadRepository, DefaultSullaChatThreadRecorder, HumanTurnSequence, type ObservedChatTurn } from './A2aVisibleDmThread';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import { ProviderQuotaGateHolder } from '../languagemodels/quota/ProviderQuotaGateHolder';
import { QuotaGateKey } from '../languagemodels/quota/QuotaGateKey';
import { QuotaWaitChatQueue } from './QuotaWaitChatQueue';
import { QuotaWaitNotifier } from './QuotaWaitNotifier';
import { QuotaWaitParkingPolicy, type QuotaWaitContext } from './QuotaWaitParkingPolicy';
import { QuotaWaitResumeCoordinator } from './QuotaWaitResumeCoordinator';
import { GraphRegistry, getAgentIdForTrigger, nextThreadId, nextMessageId } from './GraphRegistry';
import { WorkflowDecisionResumer } from '../workflow/WorkflowDecisionResumer';
import { GraphRegistryWorkflowResumeThreads } from '../workflow/GraphRegistryWorkflowResumeThreads';
import { InterruptedAgentRecoveryService } from './InterruptedAgentRecoveryService';
import { agentWaitProvider } from './AgentWaitServices';
import { AgentWaitRequest } from './AgentWaitRequest';
import { RunActivity } from './RunActivity';
import { ChatRunLoopGuard, type ChatRunCompletionDecision, type ChatRunStartDecision } from './ChatRunLoopGuard';
import { TurnOutputCounter } from './TurnOutputCounter';
import { agentJobLifecycle, returnedTaskSettlement } from './AgentJobLifecycleService';
import { delegatedThreadPersistenceKey } from './DelegatedContainerKey';
import { AgentJobTaskStatusPolicy } from './AgentJobTaskStatusPolicy';
import { parkedAgentRehydrator, type RuntimeWakeRecoveryClaim } from './ParkedAgentRehydrator';
import { ChatErrorDiagnostics } from './ChatErrorDiagnostics';
import { getSchedulerService } from './SchedulerService';
import { getWebSocketClientService, type WebSocketMessage } from './WebSocketClientService';
import { ThreadModelOverridePolicy } from './ThreadModelOverridePolicy';
import { settleHiddenAgentRuns } from './HiddenAgentRuns';
import { AbortService, throwIfAborted } from './AbortService';
import { completionInboxStore, enqueueAgentCompletion, formatCompletionBatch, registerCompletionIdleDispatcher, releaseAgentCompletionClaim, requeueAgentCompletionAfterFailure, requeueAgentCompletionQuietly, setCompletionInboxStopped, takeAgentCompletions, type PendingCompletion } from './AgentCompletionInbox';
import { recoverPendingAgentCompletions } from './AgentCompletionRecoveryService';
import { agentCompletionProvider } from '../app/Providers/AgentCompletionServiceProvider';
import { agentDefinitionService } from './AgentDefinitionService';
import { chatHeartbeatProvider } from '../app/Providers/ChatHeartbeatServiceProvider';
import type { ChatHeartbeatDeliveryOptions } from './ChatHeartbeatScheduler';
import { agentExecutionReadiness, executionAbort, waitForAutomaticAgentExecution } from './AgentExecutionReadiness';
import { acquireChatActivity, releaseChatActivity } from '@pkg/main/SleepPreventionService';
import { inboundWakeHold } from '@pkg/main/power/InboundWakeHold';
import { loadThreadState, saveThreadState } from '../nodes/ThreadStateStore';
import { awaitSteerAcknowledgements, injectSteer, markSteerDelivered, steerText, takePendingSteers } from '../utils/steerChannel';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { cleanVoiceTurnId } from '../utils/voiceTurn';
import { cliPinnedModelId } from '../languagemodels/ModelTierResolver';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { agentRestartResumePacket } from './AgentRestartResumePacket';
import { AgentJobMessagingModel } from '../database/models/AgentJobMessagingModel';
import { AgentInbox, type AgentInboxDeliveryReceipt, type AgentInboxEntry, type AgentInboxEntryDeliveryOutcome, type AgentInboxRepository, type AgentInboxTarget, type AgentInboxWakeContext, type RemoteA2aStopEnvelope } from './AgentInbox';
import type { A2aInboundEnvelope, AgentDmScope, RemoteA2aSkipNotice } from '../../shared/conversationServerA2a';
import { PostgresAgentInboxRepository } from '../app/Repositories/PostgresAgentInboxRepository';
import { PendingChatTurnRepository, type PendingChatTurn, type PendingChatTurnRecord } from '../database/repositories/PendingChatTurnRepository';
import { AmbiguousAgentInboxTargetError, NoAgentInboxTargetError, DurableAgentInboxReceiverResolver, type AgentInboxReceiverResolver } from './AgentInboxReceiverResolver';
import { DesktopPostgresConnection } from '../app/Database/DesktopPostgresConnection';
import { postgresClient } from '../database/PostgresClient';

import { frontendGraphLogger as console } from '@pkg/agent/utils/agentLogger';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { DelegatedTurnPreparer } from './DelegatedTurnPreparer';
import { ReceiverRunGuard } from './ReceiverRunGuard';
import { CompletionConsumptionRecorder } from './CompletionConsumptionRecorder';
import type { ParentInputWaitRecorder, ParentInputWaitKind, ParentInputWaitRecord } from './ParentInputWaitRecorder';
import { parentInputWaitRecorderProvider as sharedParentInputWaitRecorderProvider, type ParentInputWaitRecorderProvider } from './ParentInputWaitRecorderProvider';
import type { ConsumedInputRegistry } from './ConsumedInputRegistry';
import { AgentParentLifecycleNoticeService } from '../app/Services/AgentParentLifecycleNoticeService';
import { AgentParentLifecycleStalenessPolicy } from '../app/Services/AgentParentLifecycleStalenessPolicy';
import { AgentParentLifecycleWakePolicy } from '../app/Services/AgentParentLifecycleWakePolicy';
import { SupportSessionPolicy } from './SupportSessionPolicy';
import { DecisionAnswerDelivery, type DecisionAnswerDeliveryInput } from './DecisionAnswerDelivery';
import { workerModelRouting, installWorkerRoute, detachTerminalWorkerChat, isWorkerMappingHumanTurn } from './WorkerModelRouting';
import { ConversationThreadStore } from '../database/models/ConversationThreadStore';
import { AgentTurnStopper } from './AgentTurnStopper';
import { AbortSignalBridge } from '../app/Services/AbortSignalBridge';
import { RecoveredAgentTaskDispatcher } from './RecoveredAgentTaskDispatcher';
import { HiddenAgentRunInterrupter, HiddenAgentWakeRecovery, type HiddenWorkerResumeResult } from './HiddenAgentWakeRecovery';
import { RecoveryScheduler, type RecoveryTask } from './RecoveryScheduler';
import { AgentOrchestratorMessageFormatter } from './AgentOrchestratorMessageFormatter';
import { AgentRunLocationResolver } from './AgentRunLocationResolver';
import { DesktopOrgCloudSession } from './CloudOrgMessagingTransport';
import { DesktopOrgMessengerFactory } from './DesktopOrgMessengerFactory';
import { OrgMembershipDirectory, type OrgMembership } from './OrgMembershipDirectory';
import { OrgMessengerFleet } from './OrgMessengerFleet';
import type { OrgConversationStartRequest } from './OrgMessenger';
import type { MessageEnvelope } from '@sulla/domain';
import { OrgContactRequestDecisionPrompter } from './OrgContactRequestDecisionPrompter';
import { PostgresOrgMessagingStateRepository } from '../app/Repositories/PostgresOrgMessagingStateRepository';
import { AgentReadinessStatus } from '@pkg/shared/agentReadinessStatus';
import { isDesktopAntigravityThread } from '../languagemodels/antigravityCliConfig';
import { HumanSendWaitRecorder, type HumanSendDispatch, type HumanSendPath, type HumanSendRoute } from '@pkg/shared/HumanSend';
import Logging from '@pkg/utils/logging';
import { SystemTurnTimingClock, TurnTiming, TurnTimingDispatchContext, TurnTimingDispatchLifecycle } from './TurnTiming';
import { TurnTimingRouteLabel } from './TurnTimingRouteLabel';
import type { TurnTimingOutcome } from './TurnTiming';
import type { ModelCandidate } from '../languagemodels/modelRouter';

import type { CalendarEventData } from './CalendarClient';
import type { AgentGraphState } from '../nodes/Graph';

const HEARTBEAT_CHANNEL_ID = 'heartbeat';
const RESUME_CONTINUE_DELAY_MS = 1_000;
const RECOVERY_DISPATCH_ACCEPTANCE_TIMEOUT_MS = 60_000;
const MESSAGE_WAKE_START_RECEIPT_TIMEOUT_MS = 15_000;
const MESSAGE_WAKE_START_RECEIPT_TIMEOUT_REASON = 'The wake is still pending; no graph start was confirmed within 15 seconds.';
const CALENDAR_CHANNEL_ID = 'calendar_event';
// Dedicated channel for chats routed from a paired mobile device via the
// Cloudflare relay. Mobile messages arrive through `DesktopRelayClient`,
// which publishes them here as plain `user_message` frames. The agent
// loop picks them up the same way it picks up desktop UI messages —
// same AgentNode/BaseNode pipeline, same XML strip, same tool execution.
// Responses emitted by the agent land back on this channel; the relay
// client subscribes and forwards them up to Cloudflare → mobile.
const MOBILE_RELAY_CHANNEL_ID = 'mobile-relay';

type MessageWakeDispatchOutcome = {
  disposition: 'woken_now' | 'running_next_step' | 'could_not_wake';
  reason?: string;
};

type MessageWakeAttempt = {
  receipt: Promise<MessageWakeDispatchOutcome>;
  settled: Promise<void>;
};

export function mapInboxReceiptToA2aStatus(receipt: AgentInboxDeliveryReceipt | 'delivered' | 'queued' | 'duplicate'): { status: 'delivered' | 'failed'; reason?: string } {
  if (receipt === 'failed') return { status: 'failed', reason: 'delivery failed' };
  if (receipt === 'deferred' || receipt === 'queued') return { status: 'delivered', reason: 'queued' };
  return { status: 'delivered' };
}
const CONVERSATION_CONTAINER_IDLE_MS = 30 * 60_000;
const CONVERSATION_CONTAINER_SWITCH_WAIT_MS = 10 * 60_000;

class ConversationContainerBusyError extends Error {
  constructor() {
    super('A conversation container is still in use by another channel.');
    this.name = 'ConversationContainerBusyError';
  }
}

/**
 * Folder key for a conversation container's workspace and provider homes.
 * A hidden delegated thread always uses the key its spawn_agent run used
 * (DelegatedContainerKey), whether or not a parked identity was applied to
 * this turn: a different key escapes the per-key launch gate and lands in an
 * empty workspace. Tab jobs and every chat keep the channel-scoped key.
 * delegatedVisibility is the saved task's visibility when the caller has read it.
 */
export function conversationPersistenceKey(channelId: string, threadId: string, state: AgentGraphState, delegatedVisibility?: string): string {
  const metadata = state.metadata as any;
  const delegatedKey = metadata.containerPersistenceKey;
  if (typeof delegatedKey === 'string' && delegatedKey) return delegatedKey;
  if (metadata.delegatedJobId && delegatedVisibility === 'hidden') return delegatedThreadPersistenceKey(threadId);
  return `conversation:${ channelId }:${ threadId }`;
}

let backendGraphWebSocketServiceInstance: BackendGraphWebSocketService | null = null;

export function getBackendGraphWebSocketService(): BackendGraphWebSocketService {
  if (!backendGraphWebSocketServiceInstance) {
    if (agentExecutionReadiness.draining) throw executionAbort();
    backendGraphWebSocketServiceInstance = new BackendGraphWebSocketService();
  }
  return backendGraphWebSocketServiceInstance;
}

export function drainAgentExecution(): Promise<void> {
  agentExecutionReadiness.close();
  const current = backendGraphWebSocketServiceInstance;
  return (current?.drain() ?? Promise.resolve()).finally(() => {
    if (backendGraphWebSocketServiceInstance === current) backendGraphWebSocketServiceInstance = null;
  });
}

/**
 * A heartbeat has exclusive use of the backend thread, including graph load
 * and cleanup. Ordinary turns are counted, not serialized with one another:
 * their existing same-channel replace/steer policy still applies.
 */
interface QueuedChatHeartbeat {
  channelId: string;
  triggerType: string;
  message: string;
  threadId: string;
  scopedWorkflowId?: string;
  overrideAgentId?: string;
  inputSource?: string;
  metadata?: Record<string, any>;
  options: ChatHeartbeatDeliveryOptions;
}

interface CompletionWakeFlight {
  pending: boolean;
  acknowledgedKeys: Set<string>;
  handedOffKeys: Set<string>;
  promise: Promise<void>;
}

class ChatHeartbeatTurnGate {
  private ordinaryTurns = 0;
  private heartbeatWaiters?: Set<() => void>;
  private queuedHeartbeats: QueuedChatHeartbeat[] = [];

  get idle(): boolean { return this.ordinaryTurns === 0 && !this.heartbeatWaiters && this.queuedHeartbeats.length === 0 }

  queueHeartbeat(input: QueuedChatHeartbeat): void { this.queuedHeartbeats.push(input) }

  takeQueuedHeartbeats(): QueuedChatHeartbeat[] { return this.queuedHeartbeats.splice(0) }

  beginHeartbeat(): (() => void) | undefined {
    if (!this.idle) return;
    const waiters = this.heartbeatWaiters = new Set<() => void>();
    return () => {
      this.heartbeatWaiters = undefined;
      for (const wake of waiters) wake();
    };
  }

  beginOrdinaryTurn(): () => void {
    this.ordinaryTurns++;
    return () => { this.ordinaryTurns-- };
  }

  waitForHeartbeat(signal: AbortSignal): Promise<void> | undefined {
    const waiters = this.heartbeatWaiters;
    if (!waiters || signal.aborted) return;
    return new Promise(resolve => {
      const wake = () => {
        waiters.delete(wake);
        signal.removeEventListener('abort', wake);
        resolve();
      };
      waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
    });
  }
}

/** Arguments of BackendGraphWebSocketService.dispatchToAgent, forwarded unchanged to its in-scope body. */
type DispatchToAgentArgs = [channelId: string, triggerType: string, message: string, threadIdFromMsg?: string, scopedWorkflowId?: string, overrideAgentId?: string, inputSource?: string, metadata?: Record<string, any>, decisionInputs?: DecisionAnswerDeliveryInput[], relayController?: AbortController, heartbeat?: ChatHeartbeatDeliveryOptions, onGraphStart?: () => void, onCompletionWakeHandedOff?: (entries: PendingCompletion[]) => void, onCompletionWakeAcknowledged?: (entries: PendingCompletion[]) => void];

export class BackendGraphWebSocketService {
  /**
   * Update-install safety probe. It reads existing ownership signals without
   * constructing the lazy WebSocket service: active graph runs cover streaming
   * chats, readiness waits cover admitted-but-not-started runs, relay runs cover
   * remote streaming, and runner claims cover agent jobs between turns.
   */
  static getUpdateInstallBlockReason(): string | undefined {
    const service = backendGraphWebSocketServiceInstance;

    if (service && (service.activeAborts.size || service.relayRuns.size)) {
      return 'an agent graph/run or chat stream is active';
    }
    if (service && [...service.readinessWaits.values()].some(waiters => waiters.size > 0)) {
      return 'an agent run is waiting for readiness';
    }
    if (agentJobLifecycle.hasActiveRunner()) {
      return 'an agent job is running or waiting';
    }

    return undefined;
  }

  private readonly orchestratorMessageFormatter = new AgentOrchestratorMessageFormatter();
  private readonly runLocationResolver = new AgentRunLocationResolver();
  /** Remembers the default Sulla chat so inbound Agent DMs to Sulla land in a tab the human has open. */
  private readonly defaultSullaChatRecorder = new DefaultSullaChatThreadRecorder(new A2aVisibleThreadRepository(SullaSettingsModel));
  /** Stamps each accepted human send so the default-chat write follows send order, not setup-completion order. */
  private readonly humanTurnSequence = new HumanTurnSequence();
  private readonly wsService = getWebSocketClientService();
  private readonly schedulerService = getSchedulerService();
  private unsubscribes: (() => void)[] = [];
  // Keyed by `${channelId}|${threadId}` so concurrent threads on the same
  // channel (e.g. multiple chat tabs sharing the desktop WebSocket) can
  // run in parallel. Previously this was keyed by channelId alone, which
  // made every new tab message abort the prior tab's still-running graph.
  private activeAborts = new Map<string, AbortService>();
  /** Prevents two concurrent durable messages from starting duplicate parked-thread turns. */
  private readonly messageWakeAttempts = new Map<string, MessageWakeAttempt>();
  /** Bounded, per-service idempotency ledger for renderer human sends. */
  private readonly humanSendReceipts = new Map<string, { threadId: string; route: HumanSendRoute; path?: HumanSendPath; deliveredLive?: boolean }>();
  private readonly cancelledHumanSends = new Set<string>();
  private readonly failedBeforeAppendHumanSends = new Set<string>();
  private readonly humanSendInFlight = new Set<string>();
  private readonly pendingChatTurnRepository?: PendingChatTurnRepository;
  private readonly pendingChatTurnOwnerId = randomUUID();
  private pendingChatTurnRecoveryClaim?: Promise<PendingChatTurnRecord[]>;
  private readonly pendingChatTurnRecoveriesByThread = new Map<string, Promise<boolean>>();
  private readonly pendingChatTurnIdsInRecovery = new Set<string>();
  private readonly pendingChatTurnIdsNeedingRecoveryRetry = new Map<string, Set<string>>();
  private pendingChatTurnRecoveryRetry?: ReturnType<typeof setTimeout>;
  private pendingChatTurnRecoveryAttempt = 0;
  private disposed = false;
  private readonly pendingChatTurnIdsBeingAccepted = new Map<string, Set<string>>();
  private readonly pendingChatTurnIdsAwaitingDispatch = new Map<string, Set<string>>();
  private readonly pendingChatTurnIdsByController = new WeakMap<AbortController, Set<string>>();
  private readonly pendingChatTurnIdsByRun = new WeakMap<AbortService, Set<string>>();
  private readonly humanSendWaitRecorder = new HumanSendWaitRecorder(line => Logging.perf.log(line));
  private suspendedRuns = new Set<string>();
  private readonly pendingSleepResumes = new Map<string, object>();
  private readonly relayRuns = new Map<string, { id: string; controller: AbortController }>();
  private readonly readinessWaits = new Map<string, Set<AbortController>>();
  private heartbeatTurnGates?: Map<string, ChatHeartbeatTurnGate>;
  private readonly dispatchedRuns = new Set<Promise<unknown>>();
  private readonly recoveryAbort = new AbortController();
  private readonly recoveryScheduler = new RecoveryScheduler();
  /** Workflow and system-resume tasks never queue behind agent resume slots. */
  private readonly workflowRecoveryScheduler = new RecoveryScheduler({ concurrency: 1 });
  private readonly hiddenWorkerWakeRecovery = new HiddenAgentWakeRecovery({
    list: () => agentJobProvider.jobs.jobsForList(1, false),
    getJob: jobId => agentJobProvider.jobs.job(jobId),
  }, new HiddenAgentRunInterrupter({ get: threadId => GraphRegistry.get(threadId)?.state }), (job, taskIndex, generation, threadId) =>
    this.resumeInterruptedTask(job, taskIndex, { jobId: job.jobId, taskIndex, generation, threadId }),
  { hasPendingDecision: threadId => this.hasPendingDecision(threadId) }, undefined, this.recoveryScheduler,
  () => waitForAutomaticAgentExecution(this.recoveryAbort.signal));
  private recoveryStarted = false;
  private resolveStartupRecoveryStarted!: () => void;
  private readonly startupRecoveryStarted = new Promise<void>(resolve => { this.resolveStartupRecoveryStarted = resolve; });
  private resolveStartupResumeStageDrain!: () => void;
  private readonly startupResumeStageDrain = new Promise<void>(resolve => { this.resolveStartupResumeStageDrain = resolve; });
  private startupWorkflowGatePromise?: Promise<void>;
  private startupWorkflowInitialization?: Promise<void>;
  private wakeRecoveryPromise?: Promise<void>;
  private suspendedSinceLastRecovery = false;
  private sleepResumeSequence = 0;
  private wakeRecoverySequence = 0;
  private readonly recoveryCutoff = Date.now();
  private readonly agentInbox: AgentInbox;
  private readonly parentInputWaitRecorder: ParentInputWaitRecorder;
  private readonly consumedInputRegistry?: ConsumedInputRegistry;
  private readonly parentLifecycleNotices: AgentParentLifecycleNoticeService;
  private readonly parentLifecycleStaleness: AgentParentLifecycleStalenessPolicy;
  private readonly parentLifecycleWakePolicy: AgentParentLifecycleWakePolicy;
  private readonly decisionAnswerTaskPolicy = new AgentJobTaskStatusPolicy();
  private readonly activeCompletionConsumptions = new Map<string, CompletionConsumptionRecorder>();
  /** Coalesces completion hints only until the dispatched graph starts. */
  private readonly completionWakeFlights = new Map<string, CompletionWakeFlight>();
  /** Keeps post-start receipt settlement visible to drain after coalescing is released. */
  private readonly completionWakeSettlements = new Set<Promise<void>>();
  private decisionAnswerRetry?:           ReturnType<typeof setTimeout>;
  private decisionAnswerRetrying = false;
  private decisionAnswerGeneration = 0;
  private readonly inboxReceiverResolver: AgentInboxReceiverResolver;
  private readonly inboxRunGuard: ReceiverRunGuard;
  private chatRunLoopGuard?: ChatRunLoopGuard;
  private readonly orgMessengerFleet: OrgMessengerFleet;
  private orgMessagingAbort?: AbortController;
  private quotaWaitHandling?: Promise<void>;
  private readonly quotaWaitServiceRetries = new Map<string, ReturnType<typeof setTimeout>>();
  private quotaWaitPolicy?: QuotaWaitParkingPolicy;
  private quotaWaitChatQueue?: QuotaWaitChatQueue;
  private quotaWaitResume?: QuotaWaitResumeCoordinator;
  private quotaWaitNotifier?: QuotaWaitNotifier;

  /** The fallback supports prototype-only characterization harnesses that intentionally skip constructor side effects. */
  private prepareFreshTurn(state: AgentGraphState): void {
    (this.turnPreparer ?? new DelegatedTurnPreparer()).prepare(state);
  }
  private resumeContexts = new Map<string, {
    channelId: string; triggerType: string; threadId: string; scopedWorkflowId?: string;
    overrideAgentId?: string; inputSource?: string;
  }>();
  private subscribedChannels = new Set<string>();
  private conversationContainers = new Map<string, {
    workerMappingKey?: string;
    provider: string;
    model?: string;
    providerCliSnapshot?: import('@pkg/shared/providerCliSelection').ProviderCliSnapshot;
    agentId: string;
    lifecycle:         import('./AgentContainerLauncher').AgentContainerLifecycle;
    idleTimer:         ReturnType<typeof setTimeout>;
  }>();
  private conversationContainerStarts = new Map<string, Promise<import('./AgentContainerLauncher').AgentContainerLifecycle>>();

  hasActiveRunOnAnotherChannel(channelId: string, threadId: string): boolean {
    const currentKey = this.abortKey(channelId, threadId);
    return [...this.activeAborts.keys()].some(key => key !== currentKey && key.endsWith(`|${ threadId }`));
  }

  private async waitForOtherChannelRun(channelId: string, threadId: string): Promise<void> {
    const deadline = Date.now() + CONVERSATION_CONTAINER_SWITCH_WAIT_MS;
    while (this.hasActiveRunOnAnotherChannel(channelId, threadId)) {
      if (Date.now() >= deadline) {
        const { AgentLaunchError } = await import('./AgentContainerLauncher');
        throw new AgentLaunchError('This conversation is still busy with another agent\'s turn. Send your message again when it finishes.', true);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  private abortKey(channelId: string, threadId: string): string {
    return `${ channelId }|${ threadId }`;
  }

  private humanSendKey(channelId: string, threadId: string, sendId: string): string {
    return `${ channelId }|${ threadId }|${ sendId }`;
  }

  /** Durable input identity is the same id used in the graph transcript. */
  private async claimPendingHumanTurn(input: {
    channelId: string;
    triggerType: string;
    threadId: string;
    message: string;
    scopedWorkflowId?: string;
    overrideAgentId?: string;
    inputSource?: string;
    metadata?: Record<string, any>;
    send: HumanSendDispatch;
    acceptedSeq?: number;
    workerMappingNewHumanTurn?: boolean;
  }): Promise<string | null | undefined> {
    if (input.channelId !== SULLA_DESKTOP_CHANNEL_ID || !input.threadId || !this.pendingChatTurnRepository) return undefined;
    const messageId = `user_${ input.send.sendId }`;
    const durableMetadata: Record<string, unknown> = {};
    // Persist only fields needed to reconstruct the turn; opaque support
    // capabilities and any unrecognized renderer metadata stay out of the row.
    for (const key of [
      'agentId', 'workflowId', 'useCaseIntent', 'inputSource', 'providerId', 'modelId',
      'modelSelection', 'effort', 'runLocation', 'attachments', 'fileReferences', 'source',
    ]) {
      const value = input.metadata?.[key];
      if (value !== undefined) durableMetadata[key] = value;
    }
    durableMetadata.humanSend = {
      sendId: input.send.sendId,
      ...(input.send.coalescedSendIds?.length ? { coalescedSendIds: [...input.send.coalescedSendIds] } : {}),
      route: input.send.route,
      path: input.send.path,
      enqueuedAtMs: input.send.enqueuedAtMs,
    };
    durableMetadata.pendingUserTurnId = messageId;
    if (typeof input.acceptedSeq === 'number') durableMetadata.humanTurnAcceptedSeq = input.acceptedSeq;
    if (input.workerMappingNewHumanTurn !== undefined) durableMetadata.workerMappingNewHumanTurn = input.workerMappingNewHumanTurn;

    const turn: PendingChatTurn = {
      channelId: input.channelId,
      threadId: input.threadId,
      messageId,
      triggerType: input.triggerType,
      message: input.message,
      ...(input.scopedWorkflowId ? { scopedWorkflowId: input.scopedWorkflowId } : {}),
      ...(input.overrideAgentId ? { overrideAgentId: input.overrideAgentId } : {}),
      ...(input.inputSource ? { inputSource: input.inputSource } : {}),
      metadata: durableMetadata,
    };
    const pendingTurnKey = this.abortKey(input.channelId, input.threadId);
    this.trackPendingChatTurnId(this.pendingChatTurnIdsBeingAccepted, pendingTurnKey, messageId);
    try {
      if (await this.pendingChatTurnRepository.accept(turn, this.pendingChatTurnOwnerId)) {
        this.untrackPendingChatTurnId(this.pendingChatTurnIdsBeingAccepted, pendingTurnKey, messageId);
        this.trackPendingChatTurnId(this.pendingChatTurnIdsAwaitingDispatch, pendingTurnKey, messageId);
        this.clearCancelledHumanSendForRetry(input.channelId, input.threadId, input.send);
        return messageId;
      }
      const owned = await this.pendingChatTurnRepository.isPendingOwned(turn, this.pendingChatTurnOwnerId);
      const heldByAnotherLivePath = this.heldPendingTurnIds({ key: pendingTurnKey, messageId }).has(messageId);
      this.untrackPendingChatTurnId(this.pendingChatTurnIdsBeingAccepted, pendingTurnKey, messageId);
      if (owned && !heldByAnotherLivePath) {
        this.trackPendingChatTurnId(this.pendingChatTurnIdsAwaitingDispatch, pendingTurnKey, messageId);
        this.clearCancelledHumanSendForRetry(input.channelId, input.threadId, input.send);
        return messageId;
      }
      return null;
    } catch (error: any) {
      this.untrackPendingChatTurnId(this.pendingChatTurnIdsBeingAccepted, pendingTurnKey, messageId);
      // Durable acceptance is best-effort when Postgres is unavailable; do not
      // strand the renderer before the ordinary live dispatch can begin.
      console.warn('[BackendGraphWS] Could not persist pending human turn; dispatching without a recovery marker:', error?.name ?? 'unknown error');
      return undefined;
    }
  }

  private async recoverPendingChatTurns(): Promise<void> {
    const repository = this.pendingChatTurnRepository;
    if (!repository) return;
    try {
      const claimed = await this.claimPendingChatTurnBatch();
      if (!claimed.length) {
        this.clearPendingChatTurnRecoveryRetry();
        this.pendingChatTurnRecoveryAttempt = 0;
        return;
      }
      const recoveries = this.groupPendingChatTurns(claimed).map(turns => {
        const first = turns[0];
        const recovery = first
          ? this.pendingChatTurnRecoveriesByThread.get(this.abortKey(first.channelId, first.threadId))
          : undefined;
        return recovery ?? (first
          ? repository.hasPending(first.channelId, first.threadId).then(pending => !pending)
          : Promise.resolve(true));
      });
      const completed = await Promise.all(recoveries);
      if (completed.some(value => !value)) this.schedulePendingChatTurnRecoveryRetry();
      else {
        this.clearPendingChatTurnRecoveryRetry();
        this.pendingChatTurnRecoveryAttempt = 0;
      }
    } catch (error: any) {
      this.schedulePendingChatTurnRecoveryRetry();
      console.warn('[BackendGraphWS] Pending user turn recovery failed:', error?.name ?? 'unknown error');
    }
  }

  /** Claim once per batch, then run independent threads concurrently. */
  private claimPendingChatTurnBatch(): Promise<PendingChatTurnRecord[]> {
    const repository = this.pendingChatTurnRepository;
    if (!repository) return Promise.resolve([]);
    if (this.pendingChatTurnRecoveryClaim) return this.pendingChatTurnRecoveryClaim;

    const claim = (async() => {
      const pending = await repository.claimPending(this.pendingChatTurnOwnerId, [...this.heldPendingTurnIds()]);
      for (const turns of this.groupPendingChatTurns(pending)) this.queuePendingChatTurnRecovery(turns);
      return pending;
    })();
    this.pendingChatTurnRecoveryClaim = claim;
    void claim.finally(() => {
      if (this.pendingChatTurnRecoveryClaim === claim) this.pendingChatTurnRecoveryClaim = undefined;
    }).catch(() => undefined);
    return claim;
  }

  private groupPendingChatTurns(turns: PendingChatTurnRecord[]): PendingChatTurnRecord[][] {
    const groups = new Map<string, PendingChatTurnRecord[]>();
    for (const turn of turns) {
      const key = this.abortKey(turn.channelId, turn.threadId);
      const group = groups.get(key) ?? [];
      group.push(turn);
      groups.set(key, group);
    }
    return [...groups.values()];
  }

  private queuePendingChatTurnRecovery(turns: PendingChatTurnRecord[]): Promise<boolean> {
    const first = turns[0];
    if (!first) return Promise.resolve(true);
    for (const turn of turns) this.pendingChatTurnIdsInRecovery.add(turn.messageId);
    const key = this.abortKey(first.channelId, first.threadId);
    const previous = this.pendingChatTurnRecoveriesByThread.get(key);
    const recovery = Promise.resolve(previous).then(async previousCompleted => {
      if (previousCompleted === false) {
        await this.releasePendingChatTurns(turns);
        return false;
      }
      return this.replayPendingChatTurnGroup(turns);
    }).catch(async error => {
      await this.releasePendingChatTurns(turns);
      console.warn(`[BackendGraphWS] Pending user turn recovery failed for thread ${ first.threadId }:`, error?.name ?? 'unknown error');
      return false;
    });
    this.pendingChatTurnRecoveriesByThread.set(key, recovery);
    void recovery.then(completed => {
      if (!completed) this.schedulePendingChatTurnRecoveryRetry();
    }).catch(() => undefined);
    void recovery.finally(() => {
      for (const turn of turns) this.pendingChatTurnIdsInRecovery.delete(turn.messageId);
      if (this.pendingChatTurnRecoveriesByThread.get(key) === recovery) {
        this.pendingChatTurnRecoveriesByThread.delete(key);
      }
    }).catch(() => undefined);
    return recovery;
  }

  private async replayPendingChatTurnGroup(turns: PendingChatTurnRecord[]): Promise<boolean> {
    const repository = this.pendingChatTurnRepository;
    if (!repository) return true;
    for (const [index, turn] of turns.entries()) {
      if (this.disposed || this.recoveryAbort.signal.aborted) {
        await this.releasePendingChatTurns(turns.slice(index));
        return false;
      }
      try {
        if (!await repository.isPendingOwned(turn, this.pendingChatTurnOwnerId)) continue;
        if (this.isCancelledPendingChatTurn(turn)) {
          await repository.cancel(turn.channelId, turn.threadId, [turn.messageId]);
          continue;
        }
        const state = GraphRegistry.get(turn.threadId)?.state ?? await loadThreadState(turn.threadId);
        const messageIndex = state?.messages.findIndex(message =>
          message.id === turn.messageId || message.metadata?.pendingUserTurnId === turn.messageId) ?? -1;
        if (state && messageIndex >= 0 && state.metadata.cycleComplete === true
            && state.metadata.waitingForUser === true && this.hasAssistantReplyAfter(state, messageIndex)) {
          // The saved transcript, not stale cycle flags alone, proves the turn answered.
          await repository.completeConsumed(turn.channelId, turn.threadId, [turn.messageId], this.pendingChatTurnOwnerId);
          continue;
        }
        const receipt = await this.dispatchToAgent(
          turn.channelId,
          turn.triggerType,
          turn.message,
          turn.threadId,
          turn.scopedWorkflowId,
          turn.overrideAgentId,
          turn.inputSource,
          { ...turn.metadata, pendingUserTurnId: turn.messageId, pendingChatTurnRecoveryReplay: true },
        );
        if (receipt !== 'accepted' || await repository.isPendingOwned(turn, this.pendingChatTurnOwnerId)) {
          await this.releasePendingChatTurns(turns.slice(index));
          return false;
        }
      } catch (error: any) {
        await this.releasePendingChatTurns(turns.slice(index));
        console.warn(`[BackendGraphWS] Pending user turn recovery failed for thread ${ turn.threadId }:`, error?.name ?? 'unknown error');
        return false;
      }
    }
    return true;
  }

  private async releasePendingChatTurns(turns: PendingChatTurnRecord[]): Promise<void> {
    const repository = this.pendingChatTurnRepository;
    if (!repository) return;
    for (const turn of turns) {
      await repository.release(turn, this.pendingChatTurnOwnerId).catch(error =>
        console.warn(`[BackendGraphWS] Could not release pending user turn for thread ${ turn.threadId }:`, error?.name ?? 'unknown error'));
    }
  }

  private async releasePendingChatTurnsStillOwned(channelId: string, threadId: string, messageIds: readonly string[]): Promise<void> {
    const repository = this.pendingChatTurnRepository;
    if (!repository || !messageIds.length) return;
    const retryIds = new Set<string>();
    const key = this.abortKey(channelId, threadId);
    for (const messageId of messageIds) {
      this.untrackPendingChatTurnId(this.pendingChatTurnIdsAwaitingDispatch, key, messageId);
      this.untrackPendingChatTurnId(this.pendingChatTurnIdsBeingAccepted, key, messageId);
      const turn = { channelId, threadId, messageId };
      try {
        if (!await repository.isPendingOwned(turn, this.pendingChatTurnOwnerId)) continue;
        await repository.release(turn, this.pendingChatTurnOwnerId);
        retryIds.add(messageId);
      } catch (error: any) {
        retryIds.add(messageId);
        console.warn(`[BackendGraphWS] Could not release unsettled pending user turn for thread ${ threadId }:`, error?.name ?? 'unknown error');
      }
    }
    if (retryIds.size) {
      if (this.activeAborts.has(key) || this.readinessWaits.has(key)) {
        const scheduledIds = this.pendingChatTurnIdsNeedingRecoveryRetry.get(key) ?? new Set<string>();
        for (const messageId of retryIds) scheduledIds.add(messageId);
        this.pendingChatTurnIdsNeedingRecoveryRetry.set(key, scheduledIds);
      }
      this.schedulePendingChatTurnRecoveryRetry();
    }
  }

  private isCancelledPendingChatTurn(turn: PendingChatTurnRecord): boolean {
    const humanSend = turn.metadata.humanSend as { sendId?: unknown; coalescedSendIds?: unknown } | undefined;
    const ids = [humanSend?.sendId, ...(Array.isArray(humanSend?.coalescedSendIds) ? humanSend.coalescedSendIds : [])];
    return ids.some(id => typeof id === 'string'
      && (this.cancelledHumanSends.has(this.humanSendKey(turn.channelId, turn.threadId, id))
        || this.failedBeforeAppendHumanSends.has(this.humanSendKey(turn.channelId, turn.threadId, id))));
  }

  private async recoverPendingChatTurnsBeforeLiveSend(channelId: string, threadId: string): Promise<boolean> {
    if (channelId !== SULLA_DESKTOP_CHANNEL_ID || !this.pendingChatTurnRepository) return true;
    try {
      await this.claimPendingChatTurnBatch();
      const recovery = this.pendingChatTurnRecoveriesByThread.get(this.abortKey(channelId, threadId));
      if (recovery) return await recovery;
      // This runtime's own live markers are not recovery work. They must not
      // block the normal steer path while the owning run is still active.
      return true;
    } catch (error: any) {
      this.schedulePendingChatTurnRecoveryRetry();
      console.warn(`[BackendGraphWS] Could not order pending user turns before live send on thread ${ threadId }:`, error?.name ?? 'unknown error');
      // The durable gate is best-effort: a slow or unavailable database must
      // not prevent an ordinary live send from reaching the active graph.
      return true;
    }
  }

  private schedulePendingChatTurnRecoveryRetry(): void {
    if (this.disposed || this.recoveryAbort.signal.aborted || this.pendingChatTurnRecoveryRetry) return;
    const exponent = Math.min(this.pendingChatTurnRecoveryAttempt++, 5);
    const delayMs = Math.min(30_000, 1_000 * 2 ** exponent);
    this.pendingChatTurnRecoveryRetry = setTimeout(() => {
      this.pendingChatTurnRecoveryRetry = undefined;
      if (!this.disposed && !this.recoveryAbort.signal.aborted) {
        void this.recoverPendingChatTurns();
      }
    }, delayMs);
    this.pendingChatTurnRecoveryRetry.unref?.();
  }

  private clearPendingChatTurnRecoveryRetry(): void {
    if (this.pendingChatTurnRecoveryRetry) clearTimeout(this.pendingChatTurnRecoveryRetry);
    this.pendingChatTurnRecoveryRetry = undefined;
  }

  private hasAssistantReplyAfter(state: AgentGraphState, messageIndex: number): boolean {
    return state.messages.slice(messageIndex + 1).some((message: any) => {
      if (message?.role !== 'assistant') return false;
      const kind = message.metadata?.kind;
      if (kind === 'progress' || kind === 'notice' || kind === 'error' || kind === 'quota_wait') return false;
      return typeof message.content === 'string'
        ? message.content.trim().length > 0
        : Array.isArray(message.content) && message.content.length > 0;
    });
  }

  private consumedPendingUserTurnIds(state: AgentGraphState): string[] {
    return [...new Set(state.messages.flatMap((message: any) => {
      const id = message?.metadata?.pendingUserTurnId;
      return message?.role === 'user' && typeof id === 'string' && message.metadata?.steerPending !== true ? [id] : [];
    }))];
  }

  private pendingChatTurnIdsForStop(channelId: string, threadId: string): string[] {
    const ids = new Set<string>();
    const state = GraphRegistry.get(threadId)?.state;
    if (state) for (const id of this.consumedPendingUserTurnIds(state)) ids.add(id);
    const key = this.abortKey(channelId, threadId);
    const run = this.activeAborts.get(key);
    for (const runningId of run ? this.pendingChatTurnIdsByRun.get(run) ?? [] : []) ids.add(runningId);
    for (const pendingId of this.pendingChatTurnIdsBeingAccepted.get(key) ?? []) ids.add(pendingId);
    for (const pendingId of this.pendingChatTurnIdsAwaitingDispatch.get(key) ?? []) ids.add(pendingId);
    for (const controller of this.readinessWaits.get(key) ?? []) {
      for (const waitingId of this.pendingChatTurnIdsByController.get(controller) ?? []) ids.add(waitingId);
    }
    return [...ids];
  }

  private trackPendingChatTurnId(target: Map<string, Set<string>>, key: string, messageId: string): void {
    const ids = target.get(key) ?? new Set<string>();
    ids.add(messageId);
    target.set(key, ids);
  }

  private untrackPendingChatTurnId(target: Map<string, Set<string>>, key: string, messageId: string): void {
    const ids = target.get(key);
    if (!ids) return;
    ids.delete(messageId);
    if (!ids.size) target.delete(key);
  }

  private addPendingChatTurnToController(controller: AbortController, key: string, messageId: string): void {
    const ids = this.pendingChatTurnIdsByController.get(controller) ?? new Set<string>();
    ids.add(messageId);
    this.pendingChatTurnIdsByController.set(controller, ids);
    this.untrackPendingChatTurnId(this.pendingChatTurnIdsAwaitingDispatch, key, messageId);
  }

  private addPendingChatTurnToRun(run: AbortService, key: string, messageId: string): void {
    const ids = this.pendingChatTurnIdsByRun.get(run) ?? new Set<string>();
    ids.add(messageId);
    this.pendingChatTurnIdsByRun.set(run, ids);
    this.untrackPendingChatTurnId(this.pendingChatTurnIdsAwaitingDispatch, key, messageId);
  }

  private heldPendingTurnIds(exceptBeingAccepted?: { key: string; messageId: string }): Set<string> {
    const ids = new Set<string>();
    for (const pendingIds of this.pendingChatTurnIdsAwaitingDispatch.values()) {
      for (const messageId of pendingIds) ids.add(messageId);
    }
    for (const messageId of this.pendingChatTurnIdsInRecovery) ids.add(messageId);
    for (const [key, pendingIds] of this.pendingChatTurnIdsBeingAccepted) {
      for (const messageId of pendingIds) {
        if (key !== exceptBeingAccepted?.key || messageId !== exceptBeingAccepted.messageId) ids.add(messageId);
      }
    }
    for (const run of this.activeAborts.values()) {
      for (const messageId of this.pendingChatTurnIdsByRun.get(run) ?? []) ids.add(messageId);
    }
    for (const controllers of this.readinessWaits.values()) {
      for (const controller of controllers) {
        for (const messageId of this.pendingChatTurnIdsByController.get(controller) ?? []) ids.add(messageId);
      }
    }
    return ids;
  }

  private humanSendIds(send: HumanSendDispatch): string[] {
    const ids = [send.sendId, ...(Array.isArray(send.coalescedSendIds) ? send.coalescedSendIds : [])];
    return [...new Set(ids.filter(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))].slice(0, 101);
  }

  private clearCancelledHumanSendForRetry(channelId: string, threadId: string, send: HumanSendDispatch): void {
    if (send.route !== 'new_turn') return;
    for (const sendId of this.humanSendIds(send)) {
      const key = this.humanSendKey(channelId, threadId, sendId);
      this.cancelledHumanSends.delete(key);
      this.failedBeforeAppendHumanSends.delete(key);
    }
  }

  private markHumanSendFailedBeforeAppend(channelId: string, threadId: string, send: HumanSendDispatch): void {
    for (const sendId of this.humanSendIds(send)) {
      const key = this.humanSendKey(channelId, threadId, sendId);
      this.cancelledHumanSends.add(key);
      this.failedBeforeAppendHumanSends.add(key);
    }
    while (this.cancelledHumanSends.size > 2048) {
      const oldest = this.cancelledHumanSends.values().next().value as string | undefined;
      if (!oldest) break;
      this.cancelledHumanSends.delete(oldest);
      this.failedBeforeAppendHumanSends.delete(oldest);
    }
    while (this.failedBeforeAppendHumanSends.size > 2048) {
      const oldest = this.failedBeforeAppendHumanSends.values().next().value as string | undefined;
      if (!oldest) break;
      this.failedBeforeAppendHumanSends.delete(oldest);
    }
  }

  private emitHumanSendReceipt(channelId: string, send: HumanSendDispatch, threadId: string, status: 'accepted' | 'cancelled' | 'rejected', deliveredLive?: boolean): void {
    for (const sendId of this.humanSendIds(send)) {
      this.emitMessage(channelId, 'human_send_receipt', {
        ...send,
        sendId,
        coalescedSendIds: undefined,
        threadId,
        thread_id: threadId,
        status,
        ...(status === 'accepted' && typeof deliveredLive === 'boolean' ? { deliveredLive } : {}),
      });
    }
  }

  /** Accept once the backend owns the send in a graph state, never on optimistic UI alone. */
  private acceptHumanSend(channelId: string, threadId: string, send: HumanSendDispatch, deliveredLive?: boolean): boolean {
    const key = this.humanSendKey(channelId, threadId, send.sendId);
    const prior = this.humanSendReceipts.get(key);
    if (prior) {
      if (deliveredLive === undefined && send.route !== 'steer') {
        const hasDeferred = this.humanSendIds(send).some(sendId =>
          this.humanSendReceipts.get(this.humanSendKey(channelId, threadId, sendId))?.deliveredLive === false);
        if (hasDeferred) {
          this.markHumanSendDeliveredLive(channelId, threadId, send);
          return true;
        }
      }
      this.emitHumanSendReceipt(channelId, { ...send, route: prior.route, path: prior.path }, threadId, 'accepted', prior.deliveredLive);
      return true;
    }
    const sendIds = this.humanSendIds(send);
    const sendKeys = sendIds.map(sendId => this.humanSendKey(channelId, threadId, sendId));
    if (sendKeys.some(sendKey => this.cancelledHumanSends.has(sendKey))) {
      this.emitHumanSendReceipt(channelId, send, threadId, 'cancelled');
      for (const sendKey of sendKeys) this.humanSendInFlight.delete(sendKey);
      return false;
    }
    for (const sendKey of sendKeys) {
      this.humanSendReceipts.set(sendKey, { threadId, route: send.route, path: send.path, ...(typeof deliveredLive === 'boolean' ? { deliveredLive } : {}) });
      this.humanSendInFlight.delete(sendKey);
    }
    if (this.humanSendReceipts.size > 2048) {
      const oldest = this.humanSendReceipts.keys().next().value as string | undefined;
      if (oldest) this.humanSendReceipts.delete(oldest);
    }
    for (const sendId of sendIds) this.humanSendWaitRecorder.accepted({ ...send, sendId, coalescedSendIds: undefined }, threadId);
    this.emitHumanSendReceipt(channelId, send, threadId, 'accepted', deliveredLive);
    return true;
  }

  /** Notify the renderer once a deferred steer is actually delivered to the model/provider. */
  private markHumanSendDeliveredLive(channelId: string, threadId: string, send: HumanSendDispatch): void {
    const promotedSendIds: string[] = [];
    for (const sendId of this.humanSendIds(send)) {
      const key = this.humanSendKey(channelId, threadId, sendId);
      const prior = this.humanSendReceipts.get(key);
      if (!prior || prior.deliveredLive === true) continue;
      this.humanSendReceipts.set(key, { ...prior, route: 'steer', path: 'injected', deliveredLive: true });
      promotedSendIds.push(sendId);
    }
    if (!promotedSendIds.length) return;
    const [primarySendId, ...coalescedSendIds] = promotedSendIds;
    this.emitHumanSendReceipt(channelId, {
      ...send,
      sendId: primarySendId,
      coalescedSendIds: coalescedSendIds.length ? coalescedSendIds : undefined,
      route: 'steer',
      path: 'injected',
    }, threadId, 'accepted', true);
  }

  private rejectHumanSend(channelId: string, threadId: string, send: HumanSendDispatch): void {
    const key = this.humanSendKey(channelId, threadId, send.sendId);
    const accepted = this.humanSendReceipts.get(key);
    if (accepted) {
      this.emitHumanSendReceipt(channelId, { ...send, route: accepted.route, path: accepted.path }, threadId, 'accepted', accepted.deliveredLive);
      return;
    }
    const sendKeys = this.humanSendIds(send).map(sendId => this.humanSendKey(channelId, threadId, sendId));
    for (const sendKey of sendKeys) this.humanSendInFlight.delete(sendKey);
    const status = sendKeys.some(sendKey => this.cancelledHumanSends.has(sendKey)
        && !this.failedBeforeAppendHumanSends.has(sendKey)) ? 'cancelled' : 'rejected';
    this.emitHumanSendReceipt(channelId, send, threadId, status);
  }

  private cancelledHumanSend(channelId: string, threadId: string, send: HumanSendDispatch): boolean {
    const sendKeys = this.humanSendIds(send).map(sendId => this.humanSendKey(channelId, threadId, sendId));
    if (!sendKeys.some(key => this.cancelledHumanSends.has(key))) return false;
    this.emitHumanSendReceipt(channelId, send, threadId, 'cancelled');
    for (const key of sendKeys) this.humanSendInFlight.delete(key);
    return true;
  }

  private armConversationIdle(key: string, lifecycle: import('./AgentContainerLauncher').AgentContainerLifecycle): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const current = this.conversationContainers.get(key);
      if (current?.lifecycle !== lifecycle) return;
      const threadId = key;
      if ([...this.activeAborts.keys()].some(activeKey => activeKey.endsWith(`|${ threadId }`))) {
        current.idleTimer = this.armConversationIdle(key, lifecycle);
        return;
      }
      this.conversationContainers.delete(key);
      lifecycle.close('conversation-idle-timeout', 'BackendGraphWebSocketService.armConversationIdle')
        .catch(error => console.warn('[BackendGraphWS] Failed to reap idle conversation container:', error));
    }, CONVERSATION_CONTAINER_IDLE_MS);
    timer.unref();
    return timer;
  }

  async wakeChatHeartbeat(channel: string, threadId: string, message: string, intervalMinutes: number,
    options: ChatHeartbeatDeliveryOptions): Promise<boolean> {
    if (!options.canDispatch?.()) return false;
    // The authenticated thread is the only routing input available for a
    // targetless heartbeat. If it resolves to a parked delegated task, recover
    // that exact task identity from the backend before dispatch; a generic chat
    // wake would be rejected by the parked/terminal-thread guards or use the
    // default persona. Never accept job/task hints from heartbeat metadata.
    const parked = await parkedAgentRehydrator.resolve(threadId);
    if (parked) {
      return this.wakeParkedAgent(parked.job.parentChannel || channel, threadId, message, parked.agentId, {
        origin: 'agent_heartbeat', inputSource: 'system', intervalMinutes,
        heartbeatActor: options.actor, heartbeatChangedAt: options.changedAt,
        delegatedJobId: parked.job.jobId, delegatedTaskIndex: parked.taskIndex,
      }, options);
    }
    const receipt = await this.dispatchToAgent(channel, 'sulla-desktop', this.orchestratorMessageFormatter.format(message), threadId, undefined, undefined, 'system', {
      source: 'agent_heartbeat', inputSource: 'system', intervalMinutes,
      heartbeatActor: options.actor, heartbeatChangedAt: options.changedAt,
    }, undefined, undefined, options);
    return receipt === 'accepted';
  }

  /** Returns true when the wake actually dispatched a turn, false when a live run is already in flight. */
  async wakeParkedAgent(channelId: string, threadId: string, message: string, agentId?: string, messageMeta: Record<string, unknown> = {}, heartbeat?: ChatHeartbeatDeliveryOptions): Promise<boolean> {
    // Do not await parked-state lookup before checking a live owner: that gap
    // lets a busy turn finish and schedule its own continuation before this
    // wake decides to start another graph for the same input.
    if (heartbeat && !heartbeat.canDispatch?.()) return false;
    if (heartbeat) {
      // Only a thread already parked by a real quota refusal pays for this
      // check; every other heartbeat keeps its original ownership timing.
      const heartbeatState = GraphRegistry.get(threadId)?.state;
      if ((heartbeatState?.metadata as any)?.quotaWait && await this.recordedQuotaWait(heartbeatState)) return false;
    }
    // The authority's busy bit is a routing hint, not a dispatch veto. Try the
    // existing owner first; a stale hint falls through to normal wake routing.
    if (heartbeat && this.heartbeatBusyHint(heartbeat)
        && this.steerOrchestratorMessageIfBusy(channelId, threadId, message, messageMeta)) return true;
    const liveState = GraphRegistry.get(threadId);
    const liveWaiter = agentJobLifecycle.hasLiveWaiter(threadId);
    if (this.hasParentInputRun(channelId, threadId, liveState?.state)) {
      if ((liveWaiter || agentJobLifecycle.isRunnerOwned(threadId)) && !liveState) {
        console.warn(`[BackendGraphWS] Runner-owned thread ${ threadId } has no GraphRegistry state; waking without delivering the message.`);
        agentJobLifecycle.wake(threadId);
        return false;
      }
      return this.steerOrchestratorMessageIfBusy(channelId, threadId, message, messageMeta);
    }

    await waitForAutomaticAgentExecution(heartbeat?.readinessSignal ?? this.recoveryAbort.signal);
    if (heartbeat && !heartbeat.canDispatch?.()) return false;
    // A live owner can win while readiness is awaited. The busy hint is routing
    // information only: inject into that owner rather than dropping the beat.
    if (this.hasParentInputRun(channelId, threadId)) {
      return this.steerOrchestratorMessageIfBusy(channelId, threadId, message, messageMeta);
    }
    const parked = await parkedAgentRehydrator.resolve(threadId);
    if (!parked) throw new Error(`Thread ${ threadId } is not a parked agent job.`);
    if (heartbeat && (!heartbeat.canDispatch?.()
        || parked.job.jobId !== messageMeta.delegatedJobId || parked.taskIndex !== messageMeta.delegatedTaskIndex)) return false;
    // The manager is blocked inside spawn_agent's own in-process wait for its
    // children (waitForWake registered for this exact thread in THIS
    // process). Its own loop owns that turn's lifecycle — inject the message
    // into its live state and release the waiter instead of dispatching a
    // disconnected new turn, which would leave this exact Promise (and its
    // eventual completeJob/deliverJobCompletion once the loop returns)
    // blocked forever.
    const delegated = GraphRegistry.get(threadId);
    if (agentJobLifecycle.hasLiveWaiter(threadId)) {
      // Should not happen — the waiter and this GraphRegistry entry share the
      // same spawn_agent call's lifetime — but release the waiter either way
      // so a contradiction here cannot leak the Promise.
      if (!delegated) {
        console.warn(`[BackendGraphWS] Live waiter for thread ${ threadId } has no GraphRegistry state; waking without delivering the message.`);
        agentJobLifecycle.wake(threadId);
        return false;
      }
      await this.injectActiveParentInput(channelId, threadId, 'orchestrator',
        this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
        { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
        [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])]);
      agentJobLifecycle.wake(threadId);
      return true;
    }
    // The worker can persist its wait just before spawn_agent registers the
    // in-process waiter (or while it is still stopping its container). Keep
    // this wake on the same graph: inject now and latch the wake for
    // waitForWake() to consume once settlement begins.
    if (delegated && BackendGraphWebSocketService.runnerOwnsThread(threadId, delegated.state)) {
      await this.injectActiveParentInput(channelId, threadId, 'orchestrator',
        this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
        { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
        [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])]);
      agentJobLifecycle.wake(threadId);
      return true;
    }
    // A turn already in flight for this thread through dispatchToAgent itself
    // must receive the durable wake on its own GraphRegistry state. Never
    // start a second graph for the same thread.
    if (this.hasActiveRun(channelId, threadId)) {
      return this.injectActiveParentInput(channelId, threadId, 'orchestrator',
        this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
        { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
        [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])]);
    }
    const receipt = await this.dispatchToAgent(channelId, channelId === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop',
      this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')), threadId, undefined, agentId || parked.agentId, 'system', {
        source: 'orchestrator_job_message', ...messageMeta,
      }, undefined, undefined, heartbeat);
    return heartbeat ? receipt === 'accepted' : receipt !== 'deferred';
  }

  /** Distinguishes a live-run steer from a release of a delegated in-process wait. */
  steerOrchestratorMessageForMessageIfBusy(channelId: string, threadId: string, message: string,
    messageMeta: Record<string, unknown> = {}): {
      disposition: 'woken_now' | 'running_next_step';
      reason?: string;
    } | undefined {
    const graph = GraphRegistry.get(threadId);
    if (!this.hasParentInputRun(channelId, threadId, graph?.state)) return;
    const releasesWait = BackendGraphWebSocketService.runnerOwnsThread(threadId, graph?.state);
    const injected = this.steerOrchestratorMessageIfBusy(channelId, threadId, message, messageMeta);
    if (releasesWait) {
      return {
        disposition: 'woken_now',
        reason: 'The in-process wait was released; the message remains queued for the next model step.',
      };
    }
    return injected ? { disposition: 'running_next_step' } : undefined;
  }

  /** Routes one already-queued job message and reports what the wake actually did. */
  async wakeParkedAgentForMessage(channelId: string, threadId: string, message: string, agentId: string | undefined,
    messageMeta: Record<string, unknown> = {}): Promise<MessageWakeDispatchOutcome> {
    return this.startMessageWakeAttempt(channelId, threadId, message, agentId, messageMeta);
  }

  private async routeMessageAfterConcurrentWake(channelId: string, threadId: string, message: string, agentId: string | undefined,
    messageMeta: Record<string, unknown>, inFlight: Promise<void>): Promise<MessageWakeDispatchOutcome> {
    await inFlight.catch(() => undefined);
    const jobId = String(messageMeta.jobId ?? '');
    const taskIndex = typeof messageMeta.taskIndex === 'number' ? messageMeta.taskIndex : -1;
    const messageId = String(messageMeta.jobMessageId ?? '');
    let current: Awaited<ReturnType<typeof AgentJobMessagingModel.taskForThread>>;
    try { current = await AgentJobMessagingModel.taskForThread(threadId) }
    catch { return { disposition: 'could_not_wake', reason: 'The current task state could not be verified; the message remains queued.' } }
    if (!current || current.jobId !== jobId || current.taskIndex !== taskIndex) {
      return { disposition: 'could_not_wake', reason: 'The task no longer owns this thread; the message remains queued.' };
    }
    if (current.jobStatus === 'stopped' || current.taskStatus === 'stopped') {
      return { disposition: 'could_not_wake', reason: 'The job or task was stopped while another wake was in progress; the message remains queued.' };
    }
    if (!['running', 'parked'].includes(current.jobStatus)) {
      return { disposition: 'could_not_wake', reason: `The job is ${ current.jobStatus } now and cannot be woken; the message remains queued.` };
    }
    if (!['queued', 'running', 'parked'].includes(current.taskStatus)) {
      const state = current.taskStatus === 'completed' || current.taskStatus === 'done' || current.taskStatus === 'failed' ? 'finished' : current.taskStatus;
      return { disposition: 'could_not_wake', reason: `The task is ${ state } now and cannot be woken; the message remains queued.` };
    }
    const steered = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
    if (steered) return steered;
    if (current.taskStatus === 'running') return { disposition: 'running_next_step' };
    if (current.taskStatus === 'queued') {
      return { disposition: 'could_not_wake', reason: 'The task has not started; the message remains queued for its first model step.' };
    }
    let rows: Awaited<ReturnType<typeof AgentJobMessagingModel.messagesForTask>>;
    try { rows = await AgentJobMessagingModel.messagesForTask(jobId, taskIndex) }
    catch { return { disposition: 'could_not_wake', reason: 'The message consumption state could not be verified after the concurrent wake; the message remains queued.' } }
    if (!messageId) return { disposition: 'could_not_wake', reason: 'The durable message id could not be verified after the concurrent wake; the message remains queued.' };
    const messageRow = rows.find(row => row.id === messageId);
    if (!messageRow) return { disposition: 'could_not_wake', reason: 'The durable message could not be found after the concurrent wake; no new wake was started.' };
    if (messageRow.deliveredAt !== undefined) {
      return { disposition: 'running_next_step', reason: 'The message was consumed at a provider boundary during the concurrent wake.' };
    }
    if (current.taskStatus === 'parked') {
      if (this.hasParentInputRun(channelId, threadId)) {
        return { disposition: 'running_next_step', reason: 'A live turn still owns this thread; the message remains queued for its next provider step.' };
      }
      // The earlier wake only covered the earlier durable message. If that
      // turn ended without consuming this message, start a fresh wake rather
      // than reusing the earlier receipt as evidence that this message ran.
      return this.startMessageWakeAttempt(channelId, threadId, message, agentId, messageMeta);
    }
    return { disposition: 'running_next_step', reason: 'A wake for this thread already started; this message is queued for its next model step.' };
  }

  private startMessageWakeAttempt(channelId: string, threadId: string, message: string, agentId: string | undefined,
    messageMeta: Record<string, unknown>): Promise<MessageWakeDispatchOutcome> {
    const inFlight = this.messageWakeAttempts.get(threadId);
    if (inFlight) {
      const liveRoute = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
      if (liveRoute) {
        void this.routeMessageAfterConcurrentWake(channelId, threadId, message, agentId, messageMeta, inFlight.settled)
          .catch(error => console.warn(`[BackendGraphWS] Follow-up wake check failed for ${ threadId }:`, (error as Error)?.message ?? String(error)));
        return Promise.resolve(liveRoute);
      }
      // Do not reuse the first message's start receipt for this message. Wait
      // for that flight to end, then inspect this durable row and wake it only
      // if it remains unconsumed and the task is parked without an owner.
      return this.awaitMessageWakeStartReceipt(this.routeMessageAfterConcurrentWake(
        channelId, threadId, message, agentId, messageMeta, inFlight.settled));
    }
    let resolveReceipt!: (outcome: MessageWakeDispatchOutcome) => void;
    const receipt = new Promise<MessageWakeDispatchOutcome>(resolve => { resolveReceipt = resolve; });
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    const attempt: MessageWakeAttempt = { receipt, settled };
    let flightFinished = false;
    const finishFlight = () => {
      if (flightFinished) return;
      flightFinished = true;
      resolveSettled();
      if (this.messageWakeAttempts.get(threadId) === attempt) this.messageWakeAttempts.delete(threadId);
    };
    this.messageWakeAttempts.set(threadId, attempt);
    void this.routeParkedAgentMessage(channelId, threadId, message, agentId, messageMeta, finishFlight).then(
      resolveReceipt,
      error => {
        finishFlight();
        console.warn(`[BackendGraphWS] Parked message wake failed for ${ threadId }:`, (error as Error)?.message ?? String(error));
        resolveReceipt({ disposition: 'could_not_wake', reason: 'The wake failed before a graph turn started; the message remains queued.' });
      },
    );
    return this.awaitMessageWakeStartReceipt(receipt);
  }

  private async awaitMessageWakeStartReceipt(attempt: Promise<MessageWakeDispatchOutcome>): Promise<MessageWakeDispatchOutcome> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutReceipt = new Promise<MessageWakeDispatchOutcome>(resolve => {
      timeout = setTimeout(() => resolve({ disposition: 'could_not_wake', reason: MESSAGE_WAKE_START_RECEIPT_TIMEOUT_REASON }),
        MESSAGE_WAKE_START_RECEIPT_TIMEOUT_MS);
    });
    try { return await Promise.race([attempt, timeoutReceipt]) }
    finally { if (timeout) clearTimeout(timeout) }
  }

  private async routeParkedAgentMessage(channelId: string, threadId: string, message: string, agentId: string | undefined,
    messageMeta: Record<string, unknown>, finishFlight: () => void): Promise<MessageWakeDispatchOutcome> {
    const jobId = String(messageMeta.jobId ?? '');
    const taskIndex = typeof messageMeta.taskIndex === 'number' ? messageMeta.taskIndex : -1;
    const failed = (reason: string) => ({ disposition: 'could_not_wake' as const, reason });
    let actualGraphStarted = false;
    try {
      const currentRoute = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
      if (currentRoute) return currentRoute;

      await waitForAutomaticAgentExecution(this.recoveryAbort.signal);
      const racedRoute = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
      if (racedRoute) return racedRoute;

      const parked = await parkedAgentRehydrator.resolve(threadId);
      if (!parked) {
        const racedRoute = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
        if (racedRoute) return racedRoute;
        const latest = await AgentJobMessagingModel.taskForThread(threadId);
        if (!latest || latest.jobId !== jobId || latest.taskIndex !== taskIndex) {
          return failed('The task no longer owns this thread; the message remains queued.');
        }
        if (latest.jobStatus === 'stopped' || latest.taskStatus === 'stopped') {
          return failed('The job or task was stopped before a turn could be dispatched.');
        }
        if (!['running', 'parked'].includes(latest.jobStatus)) {
          const status = latest.jobStatus === 'completed' || latest.jobStatus === 'done' ? 'finished' : latest.jobStatus;
          return failed(`The job is ${ status } now and cannot be woken; the message remains queued.`);
        }
        if (latest.taskStatus === 'running') return { disposition: 'running_next_step' };
        if (latest.taskStatus === 'queued') {
          return failed('The task has not started; the message remains queued for its first model step.');
        }
        if (latest.taskStatus !== 'parked') {
          const status = ['completed', 'done', 'failed'].includes(latest.taskStatus) ? 'finished' : latest.taskStatus;
          return failed(`The task is ${ status } now and cannot be woken; the message remains queued.`);
        }
        return failed('The task is parked, but its thread could not be recovered; the message remains queued.');
      }
      if (parked.job.jobId !== jobId || parked.taskIndex !== taskIndex) {
        return failed('The parked thread now belongs to a different task.');
      }

      const delegated = GraphRegistry.get(threadId);
      if (agentJobLifecycle.hasLiveWaiter(threadId)) {
        if (!delegated) {
          console.warn(`[BackendGraphWS] Live waiter for thread ${ threadId } has no GraphRegistry state; releasing it to read the queued message at its next step.`);
          agentJobLifecycle.wake(threadId);
          return { disposition: 'woken_now', reason: 'The in-process wait was released; the message remains queued for the next model step.' };
        }
        await this.injectActiveParentInput(channelId, threadId, 'orchestrator',
          this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
          { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
          [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])]);
        agentJobLifecycle.wake(threadId);
        return { disposition: 'woken_now', reason: 'The in-process wait was released; the message remains queued for the next model step.' };
      }
      if (!delegated && agentJobLifecycle.isRunnerOwned(threadId)) {
        console.warn(`[BackendGraphWS] Runner-owned thread ${ threadId } has no GraphRegistry state; latching its wake to read the queued message at its next step.`);
        agentJobLifecycle.wake(threadId);
        return { disposition: 'woken_now', reason: 'The in-process wait was released; the message remains queued for the next model step.' };
      }
      if (delegated && BackendGraphWebSocketService.runnerOwnsThread(threadId, delegated.state)) {
        await this.injectActiveParentInput(channelId, threadId, 'orchestrator',
          this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
          { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
          [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])]);
        agentJobLifecycle.wake(threadId);
        return { disposition: 'woken_now', reason: 'The in-process wait was released; the message remains queued for the next model step.' };
      }
      if (this.hasActiveRun(channelId, threadId)) {
        return await this.injectActiveParentInput(channelId, threadId, 'orchestrator',
          this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
          { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
          [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])])
          ? { disposition: 'running_next_step' }
          : failed('A live turn owns this thread but did not accept the queued message.');
      }

      const latestTarget = await AgentJobMessagingModel.taskForThread(threadId);
      if (!latestTarget || latestTarget.jobId !== parked.job.jobId || latestTarget.taskIndex !== parked.taskIndex) {
        return failed('The task no longer owns this thread; the message remains queued.');
      }
      if (latestTarget.jobStatus === 'stopped' || latestTarget.taskStatus === 'stopped') {
        return failed('The job or task was stopped before a turn could be dispatched.');
      }
      if (!['running', 'parked'].includes(latestTarget.jobStatus)) {
        return failed(`The job became ${ latestTarget.jobStatus } before a turn could be dispatched.`);
      }
      if (latestTarget.taskStatus === 'running') {
        return this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta)
          ?? { disposition: 'running_next_step' };
      }
      if (latestTarget.taskStatus !== 'parked') {
        const status = ['completed', 'done', 'failed'].includes(latestTarget.taskStatus) ? 'finished' : latestTarget.taskStatus;
        return failed(`The task is ${ status } and is not parked.`);
      }
      const lastRoute = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
      if (lastRoute) return lastRoute;

      let signalGraphStart!: () => void;
      const graphStartSignal = new Promise<void>(resolve => { signalGraphStart = resolve; });
      const dispatch = this.dispatchToAgent(channelId, channelId === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop',
        this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')), threadId, undefined,
        agentId || parked.agentId, 'system', { source: 'orchestrator_job_message', ...messageMeta },
        undefined, undefined, undefined, () => { actualGraphStarted = true; signalGraphStart(); });
      const dispatchSettled = dispatch.then(
        receipt => { finishFlight(); return { kind: 'settled' as const, receipt } },
        error => { finishFlight(); return { kind: 'failed' as const, error } },
      );
      const startResult = await Promise.race([
        graphStartSignal.then(() => ({ kind: 'started' as const })),
        dispatchSettled,
      ]);
      if (startResult.kind === 'started') {
        return { disposition: 'woken_now', reason: 'The agent graph started; the durable message remains queued for provider-boundary consumption.' };
      }
      if (startResult.kind === 'failed') throw startResult.error;
      const deferredRoute = this.steerOrchestratorMessageForMessageIfBusy(channelId, threadId, message, messageMeta);
      if (deferredRoute) return deferredRoute;
      if (startResult.receipt === 'deferred') return failed('The wake was deferred before a graph turn started; the message remains queued.');
      if (startResult.receipt === 'accepted') return failed('Dispatch was accepted, but no graph start was observed; the message remains queued.');
      return failed(`The dispatch settled as ${ startResult.receipt } before a graph turn started; the message remains queued.`);
    } catch (error) {
      console.warn(`[BackendGraphWS] Parked message wake failed for ${ threadId }:`, (error as Error)?.message ?? String(error));
      const messageText = (error as Error)?.message ?? '';
      let reason: string;
      if (/not a parked agent job/i.test(messageText)) {
        let latest: Awaited<ReturnType<typeof AgentJobMessagingModel.taskForThread>>;
        try { latest = await AgentJobMessagingModel.taskForThread(threadId) }
        catch { return failed('The current task state could not be verified after the wake failed; the message remains queued.'); }
        if (!latest || latest.jobId !== jobId || latest.taskIndex !== taskIndex) {
          reason = 'The task no longer owns this thread; the message remains queued.';
        } else if (latest.jobStatus === 'stopped' || latest.taskStatus === 'stopped') {
          reason = 'The job or task was stopped before a turn could be dispatched.';
        } else if (!['running', 'parked'].includes(latest.jobStatus)) {
          const status = latest.jobStatus === 'completed' || latest.jobStatus === 'done' ? 'finished' : latest.jobStatus;
          reason = `The job is ${ status } now and cannot be woken; the message remains queued.`;
        } else if (latest.taskStatus === 'running') {
          return { disposition: 'running_next_step' };
        } else if (latest.taskStatus === 'queued') {
          reason = 'The task has not started; the message remains queued for its first model step.';
        } else {
          const status = ['completed', 'done', 'failed'].includes(latest.taskStatus) ? 'finished' : latest.taskStatus;
          reason = `The task is ${ status } now and cannot be woken; the message remains queued.`;
        }
      } else if ((error as Error)?.name === 'AbortError') {
        reason = 'Agent execution became unavailable while the wake was preparing.';
      } else {
        reason = 'The wake failed before a turn was dispatched.';
      }
      return failed(reason);
    } finally {
      if (!actualGraphStarted) finishFlight();
    }
  }

  /** Every completion claim owned by this turn, including steers injected into a live delegated run. */
  private claimedCompletionEntries(state: AgentGraphState | undefined, metadata: Record<string, any> | undefined): PendingCompletion[] {
    const entries = [
      ...(Array.isArray(metadata?.completionEntries) ? metadata.completionEntries : []),
      ...((state?.messages ?? []).flatMap((message: any) =>
        message?.metadata?.source === 'sub_agent_completion' && Array.isArray(message.metadata.completionEntries)
          ? message.metadata.completionEntries
          : [])),
    ] as PendingCompletion[];
    const unique = new Map<string, PendingCompletion>();
    for (const entry of entries) unique.set(CompletionKey.of(entry), entry);
    return [...unique.values()];
  }

  /** Add each ordinary completion as its own actionable input in a non-completion turn. */
  private appendCompletionInputs(state: AgentGraphState, entries: PendingCompletion[]): string[] {
    const appendedIds: string[] = [];
    for (const entry of entries) {
      if (CompletionKey.isStall(entry)) continue;
      const message = {
        id: nextMessageId(), role: 'user', content: formatCompletionBatch([entry]), timestamp: Date.now(),
        metadata: {
          source: 'sub_agent_completion', inputSource: 'system',
          inputProducerId: CompletionKey.inputProducerId(entry), completionEntries: [entry],
        },
      } as any;
      DeferredStallInput.appendActionable(state, message);
      appendedIds.push(message.id);
    }
    return appendedIds;
  }

  private hasParentInput(state: AgentGraphState, kind: ParentInputWaitKind, inputId: string): boolean {
    return state.messages.some((message: any) => message?.metadata?.steerPending === true
      && Array.isArray(message?.metadata?.parentInputWait)
      && message.metadata.parentInputWait.some((wait: ParentInputWaitRecord) => wait.kind === kind && wait.inputId === inputId));
  }

  /** Drop active parent-input copies on abort; their durable source is what must retry. */
  private releaseUnconsumedParentInputSteers(state: AgentGraphState): void {
    const released = new Set((state.messages as any[]).filter(message =>
      message?.metadata?.steerPending === true && Array.isArray(message?.metadata?.parentInputWait)));
    if (!released.size) return;
    state.messages.splice(0, state.messages.length, ...state.messages.filter(message => !released.has(message as any)));
  }

  private deferParentInputs(
    kind: ParentInputWaitKind,
    threadId: string,
    inputIds: string[],
    state: AgentGraphState,
    queuedAtById: Map<string, number> = new Map(),
  ): ParentInputWaitRecord[] {
    const ids = [...new Set(inputIds)].filter(id => id && !this.hasParentInput(state, kind, id));
    if (!ids.length) return [];
    const deferredAtMs = Date.now();
    const runId = typeof (state.metadata as any).runId === 'string' ? (state.metadata as any).runId : undefined;
    return ids.map(inputId => this.parentInputWaitRecorder.deferred({
      kind,
      threadId,
      inputId,
      queuedAtMs: queuedAtById.get(inputId) ?? deferredAtMs,
      deferredAtMs,
      ...(runId ? { runId } : {}),
    }));
  }

  /** Scheduler probe: inspect ownership without starting the WebSocket service. */
  static isThreadExecutionOwned(threadId: string): boolean {
    return (backendGraphWebSocketServiceInstance?.hasActiveRunForThread(threadId) ?? false)
      || BackendGraphWebSocketService.hasRuntimeOwner(threadId);
  }

  /** Completion recovery must preserve the live turn, its handoffs, and queued admission. */
  static isCompletionRecoveryOwned(channelId: string, threadId: string): boolean {
    const service = backendGraphWebSocketServiceInstance;
    if (!service) return true;
    try {
      return service.hasActiveRun(channelId, threadId)
        || service.hasActiveRunOnAnotherChannel(channelId, threadId)
        || service.hasReadinessWaitForThread(threadId)
        || service.hasCompletionWakeFlightForThread(threadId)
        || BackendGraphWebSocketService.hasPendingCompletionHandoff(threadId)
        || BackendGraphWebSocketService.hasRuntimeOwner(threadId);
    } catch {
      // Missing ownership evidence must never release a possibly live claim.
      return true;
    }
  }

  private static hasRuntimeOwner(threadId: string, state = GraphRegistry.get(threadId)?.state): boolean {
    const metadata = state?.metadata as (AgentGraphState['metadata'] & { runtimeRunnerActive?: boolean; delegatedRunActive?: boolean }) | undefined;
    return Boolean(metadata?.runtimeRunnerActive || metadata?.delegatedRunActive)
      || agentJobLifecycle.hasLiveWaiter(threadId)
      || agentJobLifecycle.isRunnerOwned(threadId);
  }

  /**
   * True when the in-process spawn_agent runner owns this thread: mid-turn
   * (delegatedRunActive), parked in waitForWake, or anywhere in between (the
   * claim covers the container stop/start around a park). Input for such a
   * thread is injected into its live state and released with wake(); a new
   * dispatchToAgent turn would launch a second copy of the agent.
   */
  private static runnerOwnsThread(threadId: string, state = GraphRegistry.get(threadId)?.state): boolean {
    return Boolean((state?.metadata as any)?.delegatedRunActive)
      || agentJobLifecycle.hasLiveWaiter(threadId)
      || agentJobLifecycle.isRunnerOwned(threadId);
  }

  /** Owned but between turns (parking, parked or resuming): a wake must release or latch for the runner. */
  private static runnerIdleOwner(threadId: string, state = GraphRegistry.get(threadId)?.state): boolean {
    return agentJobLifecycle.hasLiveWaiter(threadId)
      || (agentJobLifecycle.isRunnerOwned(threadId) && !(state?.metadata as any)?.delegatedRunActive);
  }

  private hasActiveRunForThread(threadId: string): boolean {
    const suffix = `|${ threadId }`;
    return [...this.activeAborts.keys()].some(key => key.endsWith(suffix));
  }

  /** A dispatched turn owns its thread before and during readiness/admission waits. */
  private hasReadinessWaitForThread(threadId: string): boolean {
    const suffix = `|${ threadId }`;
    return [...this.readinessWaits].some(([key, waiters]) => key.endsWith(suffix) && waiters.size > 0);
  }

  /** A completion drain owns its claim even before a dispatched turn is registered. */
  private hasCompletionWakeFlightForThread(threadId: string): boolean {
    const suffix = `|${ threadId }`;
    return [...this.completionWakeFlights.keys()].some(key => key.endsWith(suffix));
  }

  /** A pending completion steer already owns its parent-input handoff. */
  private static hasPendingCompletionHandoff(threadId: string): boolean {
    const messages = GraphRegistry.get(threadId)?.state?.messages;
    if (!Array.isArray(messages)) return false;
    return messages.some((message: any) => {
      const metadata = message?.metadata;
      if (metadata?.steerPending !== true) return false;
      const waits = Array.isArray(metadata.parentInputWait) ? metadata.parentInputWait as ParentInputWaitRecord[] : [];
      if (waits.some(wait => wait?.kind === 'completion')) return true;
      const completionEntries = Array.isArray(metadata.completionEntries) && metadata.completionEntries.length > 0;
      const deferredStalls = DeferredStallInput.read(message)?.entries;
      return metadata.source === 'sub_agent_completion' && (completionEntries || Boolean(deferredStalls?.length));
    });
  }

  private hasParentInputRun(channelId: string, threadId: string, state = GraphRegistry.get(threadId)?.state): boolean {
    return this.hasActiveRun(channelId, threadId)
      || this.hasActiveRunOnAnotherChannel(channelId, threadId)
      || BackendGraphWebSocketService.hasRuntimeOwner(threadId, state);
  }

  /** Route durable manager messages into a live graph without acknowledging before a provider boundary. */
  steerOrchestratorMessageIfBusy(channelId: string, threadId: string, message: string, messageMeta: Record<string, unknown> = {}): boolean {
    const graph = GraphRegistry.get(threadId);
    if (!this.hasParentInputRun(channelId, threadId, graph?.state)) return false;
    const liveWaiter = agentJobLifecycle.hasLiveWaiter(threadId);
    if ((liveWaiter || agentJobLifecycle.isRunnerOwned(threadId)) && !graph) {
      agentJobLifecycle.wake(threadId);
      return false;
    }
    const injected = this.injectActiveParentInput(channelId, threadId, 'orchestrator',
      this.orchestratorMessageFormatter.format(message, String(messageMeta.jobMessageKind ?? '')),
      { source: 'orchestrator_job_message', inputSource: 'system', ...messageMeta },
      [String(messageMeta.jobMessageId ?? ''), ...(Array.isArray(messageMeta.jobMessageIds) ? messageMeta.jobMessageIds.map(String) : [])]);
    if (BackendGraphWebSocketService.runnerOwnsThread(threadId, graph?.state)) agentJobLifecycle.wake(threadId);
    return injected;
  }

  /** A due heartbeat is injected into the current owner; busy is never a reason to defer it. */
  private injectHeartbeatIntoActiveOwner(channelId: string, threadId: string, content: string,
    metadata: Record<string, any> = {}, state = GraphRegistry.get(threadId)?.state): boolean {
    const turnGate = this.heartbeatTurnGates?.get(threadId);
    const settlingOwner = Boolean(turnGate && !turnGate.idle);
    if (!this.hasParentInputRun(channelId, threadId, state) && !settlingOwner) return false;
    const ids = [metadata.jobMessageId,
      ...(Array.isArray(metadata.jobMessageIds) ? metadata.jobMessageIds : [])]
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    return this.injectActiveParentInput(channelId, threadId, 'orchestrator', content, metadata, ids, [], new Map(), settlingOwner);
  }

  private heartbeatBusyHint(heartbeat?: ChatHeartbeatDeliveryOptions): boolean {
    return (heartbeat as (ChatHeartbeatDeliveryOptions & { busy?: boolean }) | undefined)?.busy === true;
  }

  private appendQueuedHeartbeats(gate: ChatHeartbeatTurnGate | undefined, state: AgentGraphState | undefined): string[] {
    if (!gate || !state) return [];
    const appendedIds: string[] = [];
    for (const heartbeat of gate.takeQueuedHeartbeats().filter(item => item.options.canDispatch?.() !== false)) {
      const id = nextMessageId();
      injectSteer(state as any, {
        id, role: 'user', content: heartbeat.message, timestamp: Date.now(),
        metadata: { ...heartbeat.metadata, source: heartbeat.metadata?.source || 'agent_heartbeat', inputSource: 'system' },
      } as any);
      appendedIds.push(id);
    }
    return appendedIds;
  }

  private removeLoopGuardInputMessages(state: AgentGraphState, messageIds: ReadonlySet<string>): void {
    if (!messageIds.size) return;
    const remaining = state.messages.filter(message => typeof message.id !== 'string' || !messageIds.has(message.id));
    state.messages.splice(0, state.messages.length, ...remaining);
  }

  private parentInputAcknowledger(
    channelId: string,
    threadId: string,
    records: ParentInputWaitRecord[],
    metadata: Record<string, any>,
    completionConsumption?: CompletionConsumptionRecorder,
  ): () => Promise<void> {
    return async() => {
      const completionIds = new Set(records.filter(wait => wait.kind === 'completion').map(wait => wait.inputId));
      const completions = (Array.isArray(metadata.completionEntries) ? metadata.completionEntries as PendingCompletion[] : [])
        .filter(entry => completionIds.has(CompletionKey.of(entry)));
      for (const entry of completions) {
        if (CompletionKey.isTaskCompletion(entry)) await agentJobProvider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now());
        await agentJobProvider.completionAcknowledgements.acknowledge(entry);
        this.completionWakeFlights.get(this.abortKey(channelId, threadId))?.acknowledgedKeys.add(CompletionKey.of(entry));
      }
      (completionConsumption ?? this.activeCompletionConsumptions.get(this.abortKey(channelId, threadId)))?.confirmConsumed(completions);

      const jobMessageIds = records.filter(wait => wait.kind === 'orchestrator').map(wait => wait.inputId);
      if (jobMessageIds.length) await AgentJobMessagingModel.markMessagesDelivered(jobMessageIds, threadId);

      const inboxMessageIds = records.filter(wait => wait.kind === 'agent_inbox').map(wait => wait.inputId);
      if (inboxMessageIds.length) await this.agentInbox.acknowledgeEntries({ channel: channelId, threadId }, inboxMessageIds);
    };
  }

  private getConsumedInputRegistry(): ConsumedInputRegistry {
    return this.consumedInputRegistry ?? sharedParentInputWaitRecorderProvider.getConsumedInputRegistry();
  }

  private getChatRunLoopGuard(): ChatRunLoopGuard {
    return (this.chatRunLoopGuard ??= new ChatRunLoopGuard());
  }

  /** A consumed input may still be present in a replay queue after its source ack failed. */
  private async filterConsumedFollowUpInputs(
    leftovers: any[],
    completions: PendingCompletion[],
  ): Promise<{ leftovers: any[]; completions: PendingCompletion[] }> {
    const waitsByMessage = leftovers.map(message => ({
      message,
      waits: Array.isArray(message.metadata?.parentInputWait) ? message.metadata.parentInputWait as ParentInputWaitRecord[] : [],
    }));
    const completionEntries = [...new Map([
      ...completions,
      ...leftovers.flatMap(message => DeferredStallInput.read(message)?.entries ?? []),
      ...leftovers.flatMap(message => Array.isArray(message.metadata?.completionEntries) ? message.metadata.completionEntries as PendingCompletion[] : []),
    ].map(entry => [CompletionKey.of(entry), entry])).values()];
    const inputIds = [...new Set([
      ...waitsByMessage.flatMap(({ waits }) => waits.map(wait => wait.inputId)),
      ...completionEntries.map(CompletionKey.of),
    ].filter(Boolean))];
    const consumedIds = new Set(await this.getConsumedInputRegistry().findConsumed(inputIds));
    if (!consumedIds.size) return { leftovers, completions };

    const acknowledgedWaitIds = new Set<string>();
    const acknowledgedCompletionIds = new Set<string>();
    for (const { message, waits } of waitsByMessage) {
      const consumedWaits = waits.filter(wait => consumedIds.has(wait.inputId) && !acknowledgedWaitIds.has(wait.inputId));
      if (!consumedWaits.length) continue;
      const waitIds = new Set(consumedWaits.map(wait => wait.inputId));
      const matchingCompletions = completionEntries.filter(entry => waitIds.has(CompletionKey.of(entry)));
      await this.parentInputWaitRecorder.acknowledgeConsumed(consumedWaits.map(wait => wait.inputId), () =>
        this.parentInputWaitRecorder.acknowledgeParentInputWaits(consumedWaits, {
          ...message.metadata,
          ...(matchingCompletions.length ? { completionEntries: matchingCompletions } : {}),
        }));
      for (const wait of consumedWaits) {
        acknowledgedWaitIds.add(wait.inputId);
        if (wait.kind === 'completion' && matchingCompletions.some(entry => CompletionKey.of(entry) === wait.inputId)) {
          acknowledgedCompletionIds.add(wait.inputId);
        }
      }
    }

    const unacknowledgedCompletions = completionEntries.filter(entry => {
      const inputId = CompletionKey.of(entry);
      return consumedIds.has(inputId) && !acknowledgedCompletionIds.has(inputId);
    });
    if (unacknowledgedCompletions.length) {
      const ids = unacknowledgedCompletions.map(CompletionKey.of);
      await this.parentInputWaitRecorder.acknowledgeConsumed(ids, async() => {
        for (const entry of unacknowledgedCompletions) {
          if (CompletionKey.isTaskCompletion(entry)) {
            await agentJobProvider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now());
          }
          await agentJobProvider.completionAcknowledgements.acknowledge(entry);
        }
      });
    }

    const stillPending = (message: any): boolean => {
      const waits = Array.isArray(message.metadata?.parentInputWait) ? message.metadata.parentInputWait as ParentInputWaitRecord[] : [];
      const messageCompletions = [
        ...(DeferredStallInput.read(message)?.entries ?? []),
        ...(Array.isArray(message.metadata?.completionEntries) ? message.metadata.completionEntries as PendingCompletion[] : []),
      ];
      return !waits.some(wait => consumedIds.has(wait.inputId))
        && !messageCompletions.some(entry => consumedIds.has(CompletionKey.of(entry)));
    };
    return {
      leftovers: leftovers.filter(stillPending),
      completions: completions.filter(entry => !consumedIds.has(CompletionKey.of(entry))),
    };
  }

  private injectActiveParentInput(
    channelId: string,
    threadId: string,
    kind: ParentInputWaitKind,
    content: string,
    metadata: Record<string, any>,
    inputIds: string[],
    completionEntries: PendingCompletion[] = [],
    queuedAtById: Map<string, number> = new Map(),
    allowHeldTurn = false,
  ): boolean {
    const graph = GraphRegistry.get(threadId);
    const state = graph?.state as AgentGraphState | undefined;
    if (!state || (!this.hasParentInputRun(channelId, threadId, state) && !allowHeldTurn)) return false;
    const ids = [...new Set(inputIds.filter(Boolean))];
    const existing = ids.filter(id => this.hasParentInput(state, kind, id));
    const newIds = ids.filter(id => !existing.includes(id));
    if (ids.length && !newIds.length) return existing.length > 0;
    const records = this.deferParentInputs(kind, threadId, newIds, state, queuedAtById);
    if (newIds.length && !records.length) return existing.length > 0;
    const selectedCompletions = kind === 'completion'
      ? completionEntries.filter(entry => records.some(wait => wait.inputId === CompletionKey.of(entry)))
      : [];
    const nextMetadata = {
      ...metadata,
      ...(selectedCompletions.length ? { completionEntries: selectedCompletions } : {}),
      ...(records.length ? { parentInputWait: records } : {}),
    };
    if (kind === 'completion') this.activeCompletionConsumptions.get(this.abortKey(channelId, threadId))?.recordInjected(selectedCompletions);
    injectSteer(state as any, {
      id: nextMessageId(),
      role: 'user',
      content,
      timestamp: Date.now(),
      metadata: nextMetadata,
    } as any, records.length ? {
      recorder: this.parentInputWaitRecorder,
      onConsumed: this.parentInputAcknowledger(channelId, threadId, records, nextMetadata, this.activeCompletionConsumptions.get(this.abortKey(channelId, threadId))),
    } : undefined);
    for (const record of records) this.parentInputWaitRecorder.injected(record);
    return true;
  }

  /** True while a turn is in flight for this thread (an idle chat is not running). */
  hasActiveRun(channelId: string, threadId: string): boolean {
    return this.activeAborts.has(this.abortKey(channelId, threadId));
  }

  /** Resolves whether this turn runs in the VM or a container. */
  resolveRunLocation(state: AgentGraphState, channelId: string): 'vm' | 'container' {
    return this.runLocationResolver.resolve(state, channelId);
  }

  /** Execute an explicitly owner-authorized API turn through the same guest
   * lifecycle used by UI chat dispatch, so CLI and Files actor mounts exist. */
  async executeOwnerApiGraph<T>(state: AgentGraphState, channelId: string, threadId: string, action: () => T, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<Awaited<T>> {
    return this.runInConversationContainer(state, channelId, threadId, action, onProgress, signal);
  }

  private async runInConversationContainer<T>(state: AgentGraphState, channelId: string, threadId: string, action: () => T, onProgress?: (message: string) => void, signal?: AbortSignal, assertOwner: () => void = () => {}): Promise<Awaited<T>> {
    const routed = await this.resolveConversationContainerModel(state, signal);
    assertOwner();
    const provider = String(routed?.provider || state.metadata.agent?.provider || '').trim();
    return executeWithContainerLifecycleRecovery(
      () => acquireWhenReady(() => { assertOwner(); return this.conversationContainer(channelId, threadId, provider, state) }, message => onProgress?.(message), signal),
      lost => {
        assertOwner();
        throwIfAborted(signal);
        return this.recoverConversationContainer(channelId, threadId, provider, state, lost);
      },
      action,
    );
  }

  private async resolveConversationContainerModel(state: AgentGraphState, signal?: AbortSignal): Promise<ModelCandidate | undefined> {
    const { InheritedModelUnavailableError, modelRouter } = await import('../languagemodels/modelRouter');
    const routedAgentId = resolveAgentIdentity(state.metadata);
    const definition = routedAgentId ? await agentDefinitionService.findBySlug(routedAgentId).catch(() => null) : null;
    const { effectiveModelChoice } = await import('../languagemodels/threadModelChoice');
    const workerRoute = !(state.metadata as any).workerModelChatOverride && (state.metadata as any).workerModelRoute;
    const inherited = !(state.metadata as any).workerModelChatOverride && state.metadata.inheritedResumeModel;
    const choice = workerRoute ? undefined : effectiveModelChoice({ provider: state.metadata.agent?.provider, model: state.metadata.agent?.model, effort: state.metadata.agent?.effort, metadata: state.metadata, agentChoice: definition?.model_choice });
    const { resolveModelSlot } = await import('../languagemodels/modelSlotRouting');
    const target = resolveModelSlot(state.metadata as any) === 'subconscious' ? 'subconscious'
      : isDesktopAntigravityThread(state.metadata) ? 'desktop' : 'agents';
    let candidates: ModelCandidate[];
    if (workerRoute) candidates = await workerModelRouting.resolveRoute(workerRoute, signal);
    else if (inherited) {
      try { candidates = [await modelRouter.checkInheritedResume(inherited)]; }
      catch (error) {
        if (!(error instanceof InheritedModelUnavailableError)) throw error;
        candidates = await modelRouter.resolve(target, choice);
      }
    } else candidates = await modelRouter.resolve(target, choice);
    return candidates[0];
  }

  constructor(
    private readonly turnPreparer = new DelegatedTurnPreparer(),
    dependencies: {
      inboxRepository?: AgentInboxRepository;
      inboxReceiverResolver?: AgentInboxReceiverResolver;
      inboxRunGuard?: ReceiverRunGuard;
      chatRunLoopGuard?: ChatRunLoopGuard;
      parentInputWaitRecorderProvider?: ParentInputWaitRecorderProvider;
      pendingChatTurnRepository?: PendingChatTurnRepository;
    } = {},
  ) {
    this.pendingChatTurnRepository = dependencies.pendingChatTurnRepository ?? new PendingChatTurnRepository(postgresClient);
    const recorderProvider = dependencies.parentInputWaitRecorderProvider ?? sharedParentInputWaitRecorderProvider;
    this.parentInputWaitRecorder = recorderProvider.get();
    this.consumedInputRegistry = recorderProvider.getConsumedInputRegistry();
    const repository = dependencies.inboxRepository ?? new PostgresAgentInboxRepository(
      new DesktopPostgresConnection(postgresClient),
      this.consumedInputRegistry,
    );
    this.chatRunLoopGuard = dependencies.chatRunLoopGuard ?? new ChatRunLoopGuard();
    this.parentLifecycleWakePolicy = new AgentParentLifecycleWakePolicy(agentJobProvider.jobs, {
      hasPendingDecision: threadId => this.hasPendingDecision(threadId),
    });
    this.parentLifecycleStaleness = new AgentParentLifecycleStalenessPolicy(agentJobProvider.states);
    this.inboxRunGuard = dependencies.inboxRunGuard ?? new ReceiverRunGuard();
    this.inboxReceiverResolver = dependencies.inboxReceiverResolver ?? new DurableAgentInboxReceiverResolver(
      agentJobProvider.jobs,
      channel => GraphRegistry.findThreadsByChannel(channel).map(candidate => ({ ...candidate, executing: this.hasActiveRun(channel, candidate.threadId) || this.inboxRunGuard.isActive({ channel, threadId: candidate.threadId }) })),
    );
    this.agentInbox = new AgentInbox(repository, {
      isRunning: target => this.inboxRunGuard.isActive(target) || this.inboxThread(target) !== undefined,
      wake: async(target, batch, entries, context) => this.wakeInbox(target, batch, entries, context),
      canWake: (target, entries) => this.canWakeParentLifecycleNotice(target, entries),
      isObsolete: (_target, entry) => this.parentLifecycleStaleness.isInboxEntryObsolete(entry),
    }, this.inboxRunGuard);
    this.parentLifecycleNotices = new AgentParentLifecycleNoticeService(agentJobProvider.states, this.agentInbox);
    const orgSession = new DesktopOrgCloudSession();
    this.orgMessengerFleet = new OrgMessengerFleet(
      new OrgMembershipDirectory(),
      new DesktopOrgMessengerFactory(
        new PostgresOrgMessagingStateRepository(new DesktopPostgresConnection(postgresClient)),
        this.agentInbox,
        { target: async envelope => ({ channel: SULLA_DESKTOP_CHANNEL_ID, threadId: envelope.data.conversationId }) },
        new OrgContactRequestDecisionPrompter(),
        { halt: async target => { if (target.threadId) await new AgentTurnStopper(this.wsService).stop(target.channel, target.threadId); } },
      ),
      { userId: () => orgSession.userId(), activeOrgId: () => orgSession.orgId() },
    );
    agentCompletionProvider.recovery.registerRecoveryOwnershipGuard((channelId, threadId) =>
      BackendGraphWebSocketService.isCompletionRecoveryOwned(channelId, threadId));
    registerCompletionIdleDispatcher((channelId, threadId) => this.handleCompletionWake(channelId, threadId));
    this.initialize();
  }

  private completionHandoff?: DelegatedCompletionHandoff;

  /** Lazy so bare test instances (Object.create) still get one. */
  private get delegatedCompletionHandoff(): DelegatedCompletionHandoff {
    return this.completionHandoff ??= new DelegatedCompletionHandoff(
      { take: takeAgentCompletions, format: formatCompletionBatch, currentEntries: (...args) => completionInboxStore.currentEntries(...args) },
      agentJobLifecycle,
      {
        firstDelivered: entry => agentJobProvider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now()),
        acknowledge:    entry => agentJobProvider.completionAcknowledgements.acknowledge(entry),
      },
      (state, message, options) => { injectSteer(state as any, message, options) },
      nextMessageId,
      Date.now,
      this.parentInputWaitRecorder,
      (channel, threadId, entries) => this.activeCompletionConsumptions.get(this.abortKey(channel, threadId))?.confirmConsumed(entries),
    );
  }

  /** Sends through the target org's own outbox; `org` (id, slug or name) defaults to the active org. */
  sendOrgMessage(envelope: import('@sulla/domain').MessageEnvelope, org?: string): Promise<void> {
    return this.orgMessengerFleet.send(envelope, org);
  }

  /** Resolves an org the human belongs to (default: active org); refuses non-member orgs. */
  resolveMessagingOrg(org?: string): Promise<OrgMembership> {
    return this.orgMessengerFleet.resolveOrg(org);
  }

  /** The target org and the caller's id on that org's host (Cloud user id, or the Server subject). */
  orgMessagingParticipant(org?: string): Promise<{ membership: OrgMembership; userId: string }> {
    return this.orgMessengerFleet.participant(org);
  }

  /** The target org's people and agent addresses, read from the org's own host. */
  loadOrgDirectory(org?: string): Promise<{ membership: OrgMembership; directory: { people: readonly unknown[] } }> {
    return this.orgMessengerFleet.loadDirectory(org);
  }

  /** Pending contact requests for the signed-in member in the target org (read-only). */
  contactRequests(org?: string): Promise<readonly import('@sulla/domain').MessageEnvelope['data'][]> {
    return this.orgMessengerFleet.contactRequests(org);
  }

  memberOrganizations(): Promise<readonly OrgMembership[]> {
    return this.orgMessengerFleet.memberOrganizations();
  }

  loadOrgInboxMessages(org?: string): Promise<{ membership: OrgMembership; messages: readonly MessageEnvelope[] }> {
    return this.orgMessengerFleet.loadInboxMessages(org);
  }

  startOrgConversation(request: OrgConversationStartRequest, org?: string): Promise<{ membership: OrgMembership; conversationId: string }> {
    return this.orgMessengerFleet.startConversation(request, org);
  }

  /** LiveEvents wake hook for org messaging; polling every 60 s remains the fallback. */
  onOrgLiveEvent(topic: string, orgId?: string): void {
    this.orgMessengerFleet.onLiveEvent(topic, orgId);
  }

  /** Store a Cloud message by its immutable id before returning to the cursor owner. */
  async receiveRemoteA2a(input: A2aInboundEnvelope | RemoteA2aStopEnvelope): Promise<'duplicate' | 'queued' | 'delivered'> {
    const envelope = this.validateRemoteA2aInput(input);
    const stop = 'localAgentId' in envelope ? envelope : undefined;
    const localAgentId = stop?.localAgentId ?? (envelope as A2aInboundEnvelope).recipientLocalAgentId;
    const localThreadId = envelope.localThreadId;
    // Remote Cloud roots are mapped by the listener to a dedicated local thread.
    // Never resolve a bare agent name here: that can pick the human's current chat.
    const target = this.remoteA2aInboxTarget(localAgentId, localThreadId);
    inboundWakeHold.hold(this.abortKey(target.channel, localThreadId), 'inbound remote A2A / Agent DM');
    const cloudMessageId = stop?.cloudMessageId ?? (envelope as A2aInboundEnvelope).cloudMessageId;
    // One human row can address several local agents, so its inbox id is per agent; A2A rows have one recipient.
    const messageId = stop
      ? `cloud-a2a-stop:${ cloudMessageId }:${ localAgentId }`
      : (envelope as A2aInboundEnvelope).authorKind === 'human'
        ? `cloud-human:${ cloudMessageId }:${ localAgentId }`
        : `cloud-a2a:${ cloudMessageId }`;
    const inboxEnvelope = stop
      ? {
        from: 'remote-a2a-system',
        kind: 'peer' as const,
        body: 'Remote A2A thread stopped after reaching the hop limit of ' + String(stop.maxHops) + '.',
        ids: {
          messageId,
          remoteA2aStop: {
            serverId: stop.serverId,
            channelId: stop.channelId,
            threadRootId: stop.threadRootId,
            maxHops: stop.maxHops,
            cloudMessageId: stop.cloudMessageId,
          },
        },
      }
      : {
        from: (envelope as A2aInboundEnvelope).sender.ownerDisplayName,
        kind: 'peer' as const,
        body: (envelope as A2aInboundEnvelope).body,
        senderLabel: (envelope as A2aInboundEnvelope).sender.displayName,
        ids: { messageId, remoteA2a: envelope as A2aInboundEnvelope },
      };
    const receipt = await this.agentInbox.receive({
      envelope: inboxEnvelope,
      target,
    }, { returnAfterDurableEnqueue: true });
    if (receipt === 'duplicate') inboundWakeHold.release(this.abortKey(target.channel, localThreadId));
    if (receipt !== 'duplicate') {
      const metadata = stop
        ? { remoteA2aStop: {
          serverId: stop.serverId,
          channelId: stop.channelId,
          threadRootId: stop.threadRootId,
          maxHops: stop.maxHops,
          cloudMessageId: stop.cloudMessageId,
        } }
        : { remoteA2a: envelope as A2aInboundEnvelope };
      this.emitMessage(target.channel, 'remote_a2a_card', { threadId: localThreadId, metadata });
    }
    return receipt;
  }

  /** Remembers where the human last talked to the built-in Sulla, so inbound DMs land in that chat. */
  private observeDefaultSullaChat(turn: ObservedChatTurn): void {
    this.defaultSullaChatRecorder?.observe(turn)
      .catch(error => console.warn('[BackendGraphWS] Could not remember the default Sulla chat:', error?.message ?? error));
  }

  /** The registered `sulla` agent is the default Sulla chat (channel and graph `sulla-desktop`); others keep their own id. */
  private remoteA2aInboxTarget(localAgentId: string, localThreadId: string): AgentInboxTarget {
    const route = new LocalA2aAgentIdentity().inboxRoute(localAgentId);
    return { channel: route.channel, threadId: localThreadId, agentId: route.graphAgentId };
  }

  /** Durably surfaces a permanent poison-message skip in its isolated local A2A thread. */
  async surfaceRemoteA2aSkipNotice(notice: RemoteA2aSkipNotice): Promise<void> {
    const value = this.validateRemoteA2aSkipNotice(notice);
    const target = this.remoteA2aInboxTarget(value.localAgentId, value.localThreadId);
    const messageId = `cloud-a2a-skip:${ encodeURIComponent(value.serverId) }:${ encodeURIComponent(value.channelId) }:${ encodeURIComponent(value.cloudMessageId) }:${ encodeURIComponent(value.localAgentId) }`;
    await this.agentInbox.receive({
      target,
      envelope: {
        from: 'remote-a2a-system',
        kind: 'peer',
        senderLabel: 'A2A delivery',
        body: `Remote A2A message at Cloud sequence ${ value.seq } was skipped so later messages could continue. Reason: ${ value.reason }`,
        ids: { messageId, remoteA2aSkip: value },
      },
    }, { returnAfterDurableEnqueue: true });
  }

  private validateRemoteA2aInput(input: unknown): A2aInboundEnvelope | RemoteA2aStopEnvelope {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid remote A2A envelope');
    const value = input as Record<string, unknown>;
    const requiredText = (field: string, maxLength = 256): string => {
      const item = value[field];
      if (typeof item !== 'string' || !item.trim() || item.length > maxLength) throw new Error('Invalid remote A2A ' + field);
      return item;
    };
    const isLocalAgentId = (agentId: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(agentId);
    if (typeof value.localAgentId === 'string') {
      const localAgentId = requiredText('localAgentId', 128);
      const localThreadId = requiredText('localThreadId');
      const maxHops = value.maxHops;
      if (!isLocalAgentId(localAgentId) || !Number.isSafeInteger(maxHops) || Number(maxHops) < 1) {
        throw new Error('Invalid remote A2A stop envelope');
      }
      return {
        serverId: requiredText('serverId'),
        channelId: requiredText('channelId'),
        threadRootId: requiredText('threadRootId'),
        localThreadId,
        maxHops: Number(maxHops),
        cloudMessageId: requiredText('cloudMessageId'),
        localAgentId,
      };
    }

    const senderValue = value.sender;
    if (!senderValue || typeof senderValue !== 'object' || Array.isArray(senderValue)) throw new Error('Invalid remote A2A sender');
    const sender = senderValue as Record<string, unknown>;
    const text = (source: Record<string, unknown>, field: string, maxLength = 256): string => {
      const item = source[field];
      if (typeof item !== 'string' || !item.trim() || item.length > maxLength) throw new Error('Invalid remote A2A ' + field);
      return item;
    };
    const recipientLocalAgentId = requiredText('recipientLocalAgentId', 128);
    const localThreadId = requiredText('localThreadId');
    const seq = value.seq;
    const hopCount = value.hopCount;
    const body = value.body;
    if (!isLocalAgentId(recipientLocalAgentId)
      || !Number.isSafeInteger(seq) || Number(seq) < 1
      || !Number.isSafeInteger(hopCount) || Number(hopCount) < 1
      || typeof body !== 'string' || !body.trim() || body.length > 4000) {
      throw new Error('Invalid remote A2A message envelope');
    }
    const deviceLabel = sender.deviceLabel;
    if (deviceLabel !== null && typeof deviceLabel !== 'string') throw new Error('Invalid remote A2A device label');
    return {
      cloudMessageId: requiredText('cloudMessageId'),
      serverId: requiredText('serverId'),
      channelId: requiredText('channelId'),
      threadRootId: requiredText('threadRootId'),
      localThreadId,
      seq: Number(seq),
      body,
      hopCount: Number(hopCount),
      sender: {
        registrationId: text(sender, 'registrationId'),
        displayName: text(sender, 'displayName'),
        ownerDisplayName: text(sender, 'ownerDisplayName'),
        deviceId: text(sender, 'deviceId'),
        deviceLabel: deviceLabel as string | null,
      },
      recipientRegistrationId: requiredText('recipientRegistrationId'),
      recipientLocalAgentId,
      receivedAt: requiredText('receivedAt', 64),
      ...this.validateRemoteA2aScope(value.scope),
      ...this.validateHumanAuthor(value),
    };
  }

  /** Human-authored rows keep their marker and, for a DM, the participant the agent answers. */
  private validateHumanAuthor(value: Record<string, unknown>): Pick<A2aInboundEnvelope, 'authorKind' | 'replyRecipientAgentId'> {
    if (value.authorKind === undefined || value.authorKind === null) return {};
    if (value.authorKind !== 'human') throw new Error('Invalid remote A2A authorKind');
    const recipient = value.replyRecipientAgentId;
    if (recipient === undefined || recipient === null) return { authorKind: 'human', replyRecipientAgentId: null };
    if (typeof recipient !== 'string' || !recipient.trim() || recipient.length > 256) throw new Error('Invalid remote A2A replyRecipientAgentId');
    return { authorKind: 'human', replyRecipientAgentId: recipient };
  }

  /** Optional on the envelope (channel A2A and older Cloud have none); when present it must be well formed. */
  private validateRemoteA2aScope(input: unknown): { scope?: AgentDmScope } {
    if (input === undefined || input === null) return {};
    if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid remote A2A scope');
    const scope = input as Record<string, unknown>;
    const scopeType = scope.scopeType;
    const scopeId = scope.scopeId;
    const scopeName = scope.scopeName;
    if ((scopeType !== 'org' && scopeType !== 'server')
      || typeof scopeId !== 'string' || !scopeId.trim() || scopeId.length > 256
      || (scopeName !== null && scopeName !== undefined && (typeof scopeName !== 'string' || scopeName.length > 256))) {
      throw new Error('Invalid remote A2A scope');
    }
    return { scope: { scopeType, scopeId, scopeName: typeof scopeName === 'string' && scopeName.trim() ? scopeName : null } };
  }

  private validateRemoteA2aSkipNotice(input: unknown): RemoteA2aSkipNotice {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid remote A2A skip notice');
    const value = input as Record<string, unknown>;
    const text = (field: string, maxLength = 256): string => {
      const item = value[field];
      if (typeof item !== 'string' || !item.trim() || item.length > maxLength) throw new Error('Invalid remote A2A skip notice ' + field);
      return item;
    };
    const seq = value.seq;
    if (!Number.isSafeInteger(seq) || Number(seq) < 0) throw new Error('Invalid remote A2A skip notice sequence');
    const localAgentId = text('localAgentId', 128);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(localAgentId)) throw new Error('Invalid remote A2A skip notice agent');
    return {
      cloudMessageId: text('cloudMessageId'),
      serverId: text('serverId'),
      channelId: text('channelId'),
      threadRootId: text('threadRootId'),
      localThreadId: text('localThreadId'),
      localAgentId,
      seq: Number(seq),
      reason: text('reason', 512),
    };
  }

  private inboxThread(target: AgentInboxTarget): string | undefined {
    if (target.threadId) return this.hasActiveRun(target.channel, target.threadId) ? target.threadId : undefined;
    const prefix = `${ target.channel }|`;
    return [...this.activeAborts.keys()].find(key => key.startsWith(prefix))?.slice(prefix.length);
  }

  private readonly deliveringDecisionThreads = new Set<string>();

  private decisionThreadOwned(channel: string, threadId: string): boolean {
    const metadata = GraphRegistry.get(threadId)?.state.metadata as any;
    return this.hasActiveRun(channel, threadId) || !!metadata?.runtimeRunnerActive || !!metadata?.delegatedRunActive || agentJobLifecycle.hasLiveWaiter(threadId)
      || agentJobLifecycle.isRunnerOwned(threadId);
  }

  private async retryDecisionAnswers(): Promise<void> {
    clearTimeout(this.decisionAnswerRetry); this.decisionAnswerRetry = undefined;
    if (agentExecutionReadiness.draining) return;
    if (this.decisionAnswerRetrying) { this.decisionAnswerRetry = setTimeout(() => { this.retryDecisionAnswers() }, 15_000); this.decisionAnswerRetry.unref?.(); return }
    this.decisionAnswerRetrying = true;
    const generation = this.decisionAnswerGeneration;
    let pending = true;
    try {
      const { decisionService } = await import('./DecisionService');
      const targets = await decisionService.pendingAnswerTargets([...this.deliveringDecisionThreads]);
      if (generation !== this.decisionAnswerGeneration) return;
      pending = targets.length > 0;
      for (const target of targets) if (!this.inboxThread(target)) this.agentInbox.flush(target).catch(error => console.warn('[BackendGraphWS] Answer remains queued:', error?.name));
    } catch { /* Durable records remain queued while storage reconnects. */ } finally { this.decisionAnswerRetrying = false }
    if (generation !== this.decisionAnswerGeneration) return;
    if (pending && !agentExecutionReadiness.draining) {
      this.decisionAnswerRetry = setTimeout(() => { this.retryDecisionAnswers() }, 15_000);
      this.decisionAnswerRetry.unref?.();
    }
  }

  private async wakeInbox(target: AgentInboxTarget, batch: string, entries: AgentInboxEntry[], context?: AgentInboxWakeContext): Promise<AgentInboxDeliveryReceipt> {
    if (!entries.length) return 'accepted';
    return this.wakeInboxBatch(target, batch, entries, context);
  }

  /** A direct child state notice supersedes an ordinary timed wait; terminal/paused tasks never reach this path. */
  private async cancelLifecycleParentWait(threadId: string): Promise<void> {
    const job = await agentJobProvider.jobs.findByTaskThread(threadId);
    const taskIndex = job?.tasks.findIndex(task => task.threadId === threadId) ?? -1;
    if (!job || taskIndex < 0 || job.tasks[taskIndex]?.status !== 'parked') return;
    await agentWaitProvider.cancel(job.jobId, taskIndex);
  }

  /** Respect an explicitly paused/stopped direct parent while keeping its durable inbox unread. */
  private async canWakeParentLifecycleNotice(target: AgentInboxTarget, entries: AgentInboxEntry[]): Promise<boolean> {
    if (!entries.some(entry => entry.envelope.ids?.parentLifecycleNotice === true)) return true;
    if (!target.threadId) return false;
    return this.parentLifecycleWakePolicy.canWake(target.threadId);
  }

  private async wakeRemoteA2aEntry(target: AgentInboxTarget, entry: AgentInboxEntry, runGuardReserved: boolean): Promise<AgentInboxEntryDeliveryOutcome> {
    const threadId = target.threadId || this.inboxThread(target);
    const targetState = threadId ? GraphRegistry.get(threadId)?.state : undefined;
    const activeThreadRun = !!threadId && (this.hasActiveRun(target.channel, threadId)
      || BackendGraphWebSocketService.runnerOwnsThread(threadId, targetState));
    const inboxMessageId = entry.envelope.ids.messageId;
    const metadata = {
      source: 'agent_inbox',
      inputSource: 'system',
      inputProducerId: InputProducerId.agentInbox(inboxMessageId),
      inboxMessageIds: [inboxMessageId],
      inboxMessageKinds: [entry.envelope.kind],
      ...(entry.envelope.ids.remoteA2a ? { remoteA2a: entry.envelope.ids.remoteA2a } : {}),
      ...(entry.envelope.ids.remoteA2aStop ? { remoteA2aStop: entry.envelope.ids.remoteA2aStop } : {}),
      ...(entry.envelope.ids.remoteA2aSkip ? { remoteA2aSkip: entry.envelope.ids.remoteA2aSkip } : {}),
    };
    const content = this.agentInbox.render([entry]);
    if (activeThreadRun && threadId) {
      const injected = await this.injectActiveParentInput(
        target.channel,
        threadId,
        'agent_inbox',
        content,
        metadata,
        [inboxMessageId],
        [],
        new Map([[inboxMessageId, entry.queuedAtMs ?? Date.now()]]),
      );
      return injected ? 'steered' : 'failed';
    }
    // AgentInbox.flush owns this reservation while calling wake; only an
    // independently active reservation should defer an otherwise idle wake.
    if (this.inboxThread(target) || (this.inboxRunGuard.isActive(target) && !runGuardReserved)) return 'deferred';
    return this.dispatchToAgent(
      target.channel,
      target.channel === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop',
      content,
      threadId,
      undefined,
      target.agentId || target.channel,
      'system',
      metadata,
    );
  }

  private async wakeInboxBatch(target: AgentInboxTarget, batch: string, entries: AgentInboxEntry[], context?: AgentInboxWakeContext): Promise<AgentInboxDeliveryReceipt> {
    // Each durable inbox row starts its own graph input, independent of its batch position.
    // Report each entry's outcome to AgentInbox's claim session instead of acknowledging
    // directly so AgentInbox owns single retried ack, live-claim lease renewal, and counts.
    // Continue across active-run 'steered' entries so sibling entries are not truncated or
    // head-of-line starved; stop immediately on idle/policy/busy 'deferred' or 'failed'.
    let steeredAny = false;
    for (const entry of entries) {
      const rendered = entries.length === 1 ? batch : this.agentInbox.render([entry]);
      const outcome = await this.dispatchSingleInboxEntry(target, rendered, entry, context);
      if (outcome === 'accepted' || outcome === 'obsolete') {
        const settled = context?.settleEntry ? await context.settleEntry(entry, outcome) : true;
        if (!settled) return 'failed';
        continue;
      }
      if (outcome === 'steered') {
        steeredAny = true;
        const settled = context?.settleEntry ? await context.settleEntry(entry, 'steered') : true;
        if (!settled) return 'failed';
        continue;
      }
      await context?.settleEntry?.(entry, outcome);
      return outcome;
    }
    return steeredAny ? 'deferred' : 'accepted';
  }

  private async dispatchSingleInboxEntry(
    target: AgentInboxTarget,
    rendered: string,
    entry: AgentInboxEntry,
    context?: AgentInboxWakeContext,
  ): Promise<AgentInboxEntryDeliveryOutcome> {
    if (this.parentLifecycleStaleness && await this.parentLifecycleStaleness.isInboxEntryObsolete(entry)) {
      return 'obsolete';
    }
    // Revalidate immediately before graph delivery; the parent may have been
    // explicitly paused or stopped while the row was queued or mid-batch.
    if (!await this.canWakeParentLifecycleNotice(target, [entry])) return 'deferred';
    if (entry.envelope.ids?.remoteA2a || entry.envelope.ids?.remoteA2aStop || entry.envelope.ids?.remoteA2aSkip) {
      return this.wakeRemoteA2aEntry(target, entry, context?.runGuardReserved === true);
    }
    return this.wakeStandardInboxEntry(target, rendered, entry, context);
  }

  private async wakeStandardInboxEntry(
    target: AgentInboxTarget,
    rendered: string,
    entry: AgentInboxEntry,
    context?: AgentInboxWakeContext,
  ): Promise<AgentInboxEntryDeliveryOutcome> {
    const human = entry.envelope.kind === 'human';
    const threadId = target.threadId || this.inboxThread(target);
    const targetState = target.threadId ? GraphRegistry.get(target.threadId)?.state : undefined;
    const activeThreadRun = !!target.threadId && (this.hasActiveRun(target.channel, target.threadId)
      || BackendGraphWebSocketService.runnerOwnsThread(target.threadId, targetState));
    const steerable = entry.envelope.kind !== 'human' && entry.envelope.kind !== 'decision';
    const lifecycleNotice = steerable && entry.envelope.ids?.parentLifecycleNotice === true;
    if (activeThreadRun && steerable) {
      if (lifecycleNotice && target.threadId) await this.cancelLifecycleParentWait(target.threadId);
      const inboxMessageId = entry.envelope.ids.messageId;
      const inboxMessageIds = [inboxMessageId];
      const queuedAtById = new Map<string, number>([[inboxMessageId, entry.queuedAtMs ?? Date.now()]]);
      const injected = await this.injectActiveParentInput(target.channel, target.threadId!, 'agent_inbox', rendered, {
        source: 'agent_inbox',
        inputSource: 'system',
        inputProducerId: InputProducerId.agentInbox(inboxMessageId),
        inboxMessageIds,
        inboxMessageKinds: [entry.envelope.kind],
        relayed: entry.envelope.ids.relayed === true,
      }, inboxMessageIds, [], queuedAtById);
      const hasLiveWaiter = target.threadId ? agentJobLifecycle.hasLiveWaiter(target.threadId) : false;
      if (lifecycleNotice && target.threadId && (hasLiveWaiter
        || (injected && BackendGraphWebSocketService.runnerOwnsThread(target.threadId, targetState)))) {
        // A nested manager can be parked inside spawn_agent while its outer
        // dispatch remains active. The injected system steer must release that
        // runner's waiter; starting a second graph would orphan its own loop.
        agentJobLifecycle.wake(target.threadId);
      }
      // Active-run steering is intentionally not acknowledged now: the
      // provider-boundary callback owns that transition, while Stop falls back
      // to the durable row. Return 'steered' when injected so sibling steer
      // entries in the same batch are also steered rather than truncated.
      return injected ? 'steered' : 'deferred';
    }
    // AgentInbox.flush may pass its synchronous reservation through; a different active
    // reservation still defers non-human delivery, while direct human input keeps main's path.
    if (this.inboxThread(target) || (!human && this.inboxRunGuard?.isActive(target) && context?.runGuardReserved !== true)
      || (human && target.threadId && this.decisionThreadOwned(target.channel, target.threadId))) return 'deferred';
    if (lifecycleNotice && threadId) await this.cancelLifecycleParentWait(threadId);
    const decisionId = DecisionAnswerDelivery.decisionIdFromOutboxId(entry.envelope.ids?.messageId);
    const humanDecisionId = human ? decisionId : undefined;
    const decisionInput = decisionId ? entry : undefined;
    const decisionInputs = decisionId
      ? [{ id: entry.envelope.ids.messageId, attempt: String((entry.envelope.ids as any).answerAttempt ?? ''), body: entry.envelope.body }]
      : [];
    if (humanDecisionId && decisionInput && threadId) {
      const allowed = await this.decisionAnswerAdmitsOrdinaryInput(target.channel, threadId, humanDecisionId);
      if (!allowed) {
        const attempt = String((decisionInput.envelope.ids as any).answerAttempt ?? '');
        const { decisionService } = await import('./DecisionService');
        return await decisionService.markQuestionAnswerUnavailable(humanDecisionId, attempt, threadId) ? 'accepted' : 'deferred';
      }
    }
    if (human && threadId) this.deliveringDecisionThreads.add(threadId);
    try {
      let receiverAgentId = target.agentId;
      if (human) {
        const recordedIdentity = entry.target?.agentId;
        // On the shared desktop channel the recorded receiver may be only the transport default
        // (conversation_history.agent_id); an exact agent saved on the thread is the real role.
        const recordedSharedDefault = target.channel === SULLA_DESKTOP_CHANNEL_ID && recordedIdentity === SULLA_DESKTOP_CHANNEL_ID;
        let savedIdentity = (!recordedIdentity || recordedSharedDefault) && threadId ? resolveAgentIdentity((GraphRegistry.get(threadId)?.state ?? await loadThreadState(threadId))?.metadata) : '';
        // After a restart or Redis expiry the graph is rebuilt with only the shared default identity;
        // the exact agent the user selected on the linked chat is then the saved role. A failed read
        // throws, so the answer stays undelivered for retry instead of running on the default agent.
        if (target.channel === SULLA_DESKTOP_CHANNEL_ID && threadId && (!recordedIdentity || recordedSharedDefault) && (!savedIdentity || savedIdentity === SULLA_DESKTOP_CHANNEL_ID)) {
          const selected = await ConversationThreadStore.findSelectedAgent(threadId);
          if (selected && selected !== SULLA_DESKTOP_CHANNEL_ID) savedIdentity = selected;
        }
        receiverAgentId = (recordedSharedDefault ? savedIdentity || recordedIdentity : recordedIdentity || savedIdentity) || target.agentId || (target.channel !== SULLA_DESKTOP_CHANNEL_ID && target.channel !== HEARTBEAT_CHANNEL_ID ? target.channel : undefined);
      }
      return await this.dispatchToAgent(
        target.channel,
        target.channel === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop',
        rendered,
        threadId,
        undefined,
        receiverAgentId,
        human ? 'keyboard' : 'system',
        {
          source: 'agent_inbox', workerMappingNewHumanTurn: human,
          inputProducerId: InputProducerId.agentInbox(entry.envelope.ids.messageId),
          inboxMessageIds: [entry.envelope.ids.messageId],
          inboxMessageKinds: [entry.envelope.kind],
          relayed: entry.envelope.ids.relayed === true,
          ...(humanDecisionId ? { humanSend: {
            sendId: DecisionAnswerDelivery.sendId(humanDecisionId), route: 'idle', path: 'sent_fresh',
            enqueuedAtMs: entry.queuedAtMs ?? Date.now(),
          } satisfies HumanSendDispatch } : {}),
        },
        decisionInputs,
      );
    } finally { if (human && threadId) this.deliveringDecisionThreads.delete(threadId); }
  }

  private async decisionAnswerAdmitsOrdinaryInput(channel: string, threadId: string, decisionId: string): Promise<boolean> {
    const { decisionService } = await import('./DecisionService');
    const decision = await decisionService.find(decisionId);
    if (!decision || decision.kind !== 'question' || decision.channel !== channel || decision.conversationId !== threadId
      || decision.answeredBy?.kind !== 'human' || decision.answerDelivery !== 'queued') return false;
    const expectedJobId = typeof decision.payload?.askerJobId === 'string' ? decision.payload.askerJobId : undefined;
    const expectedTaskIndex = Number(decision.payload?.askerTaskIndex);
    const job = await agentJobProvider.jobs.findByTaskThread(threadId);
    if (!job) return !expectedJobId;
    if (expectedJobId && job.jobId !== expectedJobId) return false;
    const taskIndex = job.tasks.findIndex(task => task.threadId === threadId);
    const task = job.tasks[taskIndex];
    if (!task || (Number.isInteger(expectedTaskIndex) && taskIndex !== expectedTaskIndex)) return false;
    return this.decisionAnswerTaskPolicy.admitsOrdinaryHumanInput(job.status, task.status);
  }

  /**
   * One owner for a settled completion's delivery to the parent thread. A
   * thread with a live in-process waiter (spawn_agent's own waitForWake for
   * this exact thread) owns that turn's lifecycle itself: inject the batch
   * into its live state and release the waiter so its own loop resumes,
   * completes and delivers to ITS parent. Dispatching a brand-new turn here
   * instead would run disconnected from that still-blocked Promise, leaving
   * it (and the job it is waiting to complete) blocked forever.
   */
  private handleCompletionWake(channelId: string, threadId: string): Promise<void> {
    const wakeKey = this.abortKey(channelId, threadId);
    const existing = this.completionWakeFlights.get(wakeKey);
    if (existing) {
      existing.pending = true;
      return existing.promise;
    }

    const flight: CompletionWakeFlight = {
      pending: false, acknowledgedKeys: new Set(), handedOffKeys: new Set(), promise: Promise.resolve(),
    };
    this.completionWakeFlights.set(wakeKey, flight);
    flight.promise = (async() => {
      try {
        do {
          flight.pending = false;
          try {
            await this.dispatchCompletionWakeBatch(channelId, threadId, flight);
          } catch (error) {
            console.error('[BackendGraphWS] Failed to drain completion wake:', error);
            if (this.recoveryAbort.signal.aborted) break;
          }
        } while (flight.pending);
      } catch (error) {
        // A broken retry path must not become an unhandled rejection from the
        // idle dispatcher; the inbox remains the recovery source of truth.
        console.error('[BackendGraphWS] Failed to settle completion wake:', error);
      } finally {
        // Retire the flight in this continuation so a new hint cannot attach
        // after the final pending check but before a chained finally runs.
        if (this.completionWakeFlights.get(wakeKey) === flight) this.completionWakeFlights.delete(wakeKey);
        this.completionWakeSettlements.delete(flight.promise);
      }
    })();
    this.completionWakeSettlements.add(flight.promise);
    return flight.promise;
  }

  /** Drain one stable batch through the normal dispatcher; never bypass wake admission. */
  private async dispatchCompletionWakeBatch(channelId: string, threadId: string, flight: CompletionWakeFlight): Promise<void> {
    await waitForAutomaticAgentExecution(this.recoveryAbort.signal);
    if (this.hasActiveRun(channelId, threadId)) {
      const claimed = takeAgentCompletions(channelId, threadId);
      if (!claimed.length) return;
      const regular = claimed.filter(entry => !CompletionKey.isStall(entry));
      const stalls = claimed.filter(entry => CompletionKey.isStall(entry));
      if (regular.length) {
        // Do not await advisory-stall validation before steering real helper
        // results: a later completion could otherwise overtake this batch.
        const state = GraphRegistry.get(threadId)?.state as AgentGraphState | undefined;
        const freshRegular = state ? regular.filter(entry => !this.hasParentInput(state, 'completion', CompletionKey.of(entry))) : regular;
        const queuedAtById = new Map(freshRegular.map(entry => [CompletionKey.of(entry), entry.queuedAtMs ?? Date.now()] as [string, number]));
        try {
          const injected = !freshRegular.length && state
            ? true
            : this.injectActiveParentInput(channelId, threadId, 'completion', formatCompletionBatch(freshRegular), {
              source: 'sub_agent_completion', inputSource: 'system', completionEntries: freshRegular,
            }, freshRegular.map(CompletionKey.of), freshRegular, queuedAtById);
          if (!injected) await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, regular, flight);
        } catch (error) {
          await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, regular, flight);
          console.error('[BackendGraphWS] Failed to steer completion batch:', error);
        }
      }
      if (stalls.length) {
        let currentStalls: PendingCompletion[];
        try {
          currentStalls = await completionInboxStore.currentEntries(channelId, threadId, stalls);
        } catch (error) {
          await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, stalls, flight);
          console.error('[BackendGraphWS] Failed to validate completion stalls:', error);
          return;
        }
        if (!currentStalls.length) return;
        const state = GraphRegistry.get(threadId)?.state as AgentGraphState | undefined;
        const freshStalls = state ? currentStalls.filter(entry => !this.hasParentInput(state, 'completion', CompletionKey.of(entry))) : currentStalls;
        const queuedAtById = new Map(freshStalls.map(entry => [CompletionKey.of(entry), entry.queuedAtMs ?? Date.now()] as [string, number]));
        try {
          const injected = !freshStalls.length && state
            ? true
            : this.injectActiveParentInput(channelId, threadId, 'completion', formatCompletionBatch(freshStalls), {
              source: 'sub_agent_completion', inputSource: 'system', completionEntries: freshStalls,
            }, freshStalls.map(CompletionKey.of), freshStalls, queuedAtById);
          if (!injected) await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, currentStalls, flight);
        } catch (error) {
          await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, currentStalls, flight);
          console.error('[BackendGraphWS] Failed to steer completion stalls:', error);
        }
      }
      return;
    }
    const delegated = GraphRegistry.get(threadId);
    // A runner-owned delegated manager (parked or mid-turn) gets the batch
    // injected and its runner woken; never a second, disconnected turn.
    if (await this.delegatedCompletionHandoff.deliver(channelId, threadId, delegated?.state as any)) return;
    let entries = takeAgentCompletions(channelId, threadId);
    if (!entries.length) return;
    try {
      const terminal = await parkedAgentRehydrator.isTerminalDelegatedThread(threadId);
      // A human stop is final. Child results remain readable and durably
      // undelivered, but must never resurrect the stopped parent thread.
      // Drop the in-memory claim so a later recovery enqueue is not discarded as a duplicate.
      if (terminal) {
        for (const entry of entries) releaseAgentCompletionClaim(entry);
        return;
      }
      const parked = await parkedAgentRehydrator.resolve(threadId);
      // Include arrivals that landed during async routing checks in this same
      // parent turn. Later arrivals set the flight's pending bit and drain next.
      entries = this.mergeCompletionWakeEntries(entries, takeAgentCompletions(channelId, threadId));
      // Same trigger mapping as handleChannelMessage: only heartbeat has its own
      // trigger; mobile-relay and custom agent channels dispatch as sulla-desktop.
      const triggerType = channelId === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop';
      // Wake the agent that owns the thread. The trigger default is the typed
      // sulla-desktop agent, so a voice thread's worker results came back from
      // the heavy agent instead of as a short spoken reply.
      const threadAgentId = String((delegated?.state.metadata as any)?.agentId || parked?.agentId || '').trim() || undefined;
      const batchKeys = new Set(entries.map(CompletionKey.of));
      const receipt = await this.dispatchToAgent(channelId, triggerType, '', threadId, undefined, threadAgentId, 'system', {
        source: 'sub_agent_completion', completionEntries: entries, renderCompletionEntries: true,
      }, undefined, undefined, undefined,
      () => this.releaseCompletionWakeFlightAtGraphStart(channelId, threadId, flight),
      handedOff => handedOff.forEach(entry => {
        const key = CompletionKey.of(entry);
        if (batchKeys.has(key)) flight.handedOffKeys.add(key);
      }),
      acknowledged => acknowledged.forEach(entry => {
        const key = CompletionKey.of(entry);
        if (batchKeys.has(key)) flight.acknowledgedKeys.add(key);
      }));
      if (receipt !== 'accepted') await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, entries, flight);
    } catch (error) {
      await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, entries, flight);
      console.error('[BackendGraphWS] Failed to dispatch completion batch:', error);
    }
  }

  /** Release batch coalescing at graph start so later completions can steer the live owner. */
  private releaseCompletionWakeFlightAtGraphStart(channelId: string, threadId: string, flight: CompletionWakeFlight): void {
    const wakeKey = this.abortKey(channelId, threadId);
    if (this.completionWakeFlights.get(wakeKey) !== flight) return;
    const pending = flight.pending;
    flight.pending = false;
    this.completionWakeFlights.delete(wakeKey);
    if (!pending || this.recoveryAbort.signal.aborted) return;
    // Arrivals coalesced during route/admission setup need an immediate active
    // drain now that the graph owns the thread. Never await it from this start
    // callback: it may itself steer into the graph we're starting.
    void this.handleCompletionWake(channelId, threadId).catch(error => {
      console.error('[BackendGraphWS] Failed to drain startup completion arrivals:', error);
    });
  }

  /** Stable identity/order when arrivals race the async routing check. */
  private mergeCompletionWakeEntries(...batches: PendingCompletion[][]): PendingCompletion[] {
    const unique = new Map<string, PendingCompletion>();
    for (const entry of batches.flat()) {
      const key = CompletionKey.of(entry);
      if (!unique.has(key)) unique.set(key, entry);
    }
    return [...unique.values()].sort((left, right) => (left.queuedAtMs ?? 0) - (right.queuedAtMs ?? 0));
  }

  /** Failed or deferred receipts release process-local claims, never acknowledge durable results. */
  private async requeueUnacknowledgedCompletionWakeEntries(
    channelId: string,
    threadId: string,
    entries: PendingCompletion[],
    flight: CompletionWakeFlight,
  ): Promise<void> {
    const unacknowledged = new Set(entries
      .filter(entry => {
        const key = CompletionKey.of(entry);
        return !flight.acknowledgedKeys.has(key) && !flight.handedOffKeys.has(key);
      })
      .map(CompletionKey.of));
    const taskCompletions = entries.filter(entry => unacknowledged.has(CompletionKey.of(entry)) && CompletionKey.isTaskCompletion(entry));
    const byJob = new Map<string, PendingCompletion[]>();
    for (const entry of taskCompletions) {
      const jobEntries = byJob.get(entry.jobId) ?? [];
      jobEntries.push(entry);
      byJob.set(entry.jobId, jobEntries);
    }
    for (const [jobId, jobEntries] of byJob) {
      try {
        const job = await agentJobProvider.jobs.job(jobId);
        for (const entry of jobEntries) {
          if (job?.completionDeliveredAt || job?.tasks[entry.taskIndex]?.completionDeliveredAt) {
            unacknowledged.delete(CompletionKey.of(entry));
            flight.acknowledgedKeys.add(CompletionKey.of(entry));
          }
        }
      } catch (error) {
        console.warn(`[BackendGraphWS] Could not verify durable completion delivery for ${ jobId } before retry:`, error);
      }
    }
    for (const entry of entries) {
      if (!unacknowledged.has(CompletionKey.of(entry))) continue;
      // The inbox owns exponential capped retry; dispatching here would hot-loop
      // on no-provider, readiness, or admission failures.
      requeueAgentCompletionAfterFailure(channelId, threadId, entry);
    }
  }

  async drain(): Promise<void> {
    this.recoveryAbort.abort();
    this.clearPendingChatTurnRecoveryRetry();
    this.hiddenWorkerWakeRecovery.dispose();
    for (const waits of this.readinessWaits.values()) for (const wait of waits) wait.abort();
    this.unsubscribes.forEach(unsubscribe => unsubscribe());
    this.unsubscribes = [];
    agentWaitProvider.scheduler.stop();
    const stopMemoryWriters = import('../app/Providers/MemoryWriterInboxServiceProvider')
      .then(({ memoryWriterInboxProvider }) => memoryWriterInboxProvider.stopWriters(10_000))
      .catch(error => console.warn('[BackendGraphWS] Memory writers failed to stop:', error));
    for (const abort of this.activeAborts.values()) abort.abort();
    GraphRegistry.abortRuntimeRuns();
    await Promise.all([
      (async() => {
        while (this.dispatchedRuns.size || this.completionWakeSettlements.size) {
          const pending = new Set<Promise<unknown>>([
            ...this.dispatchedRuns,
            ...this.completionWakeSettlements,
          ]);
          if (!pending.size) break;
          await Promise.allSettled([...pending]);
        }
      })(),
      settleHiddenAgentRuns(),
      stopMemoryWriters,
    ]);
    this.dispose();
  }

  dispose(): void {
    this.disposed = true;
    this.recoveryAbort.abort();
    this.clearPendingChatTurnRecoveryRetry();
    this.parentLifecycleNotices.stop();
    this.quotaWaitNotifier?.dispose();
    this.quotaWaitResume?.dispose();
    this.quotaWaitHandling = undefined;
    for (const retry of this.quotaWaitServiceRetries.values()) clearTimeout(retry);
    this.quotaWaitServiceRetries.clear();
    this.orgMessagingAbort?.abort();
    this.orgMessagingAbort = undefined;
    this.decisionAnswerGeneration++;
    clearTimeout(this.decisionAnswerRetry); this.decisionAnswerRetry = undefined;
    this.unsubscribes.forEach(unsub => unsub());
    this.unsubscribes = [];
    for (const [, abort] of this.activeAborts) {
      abort.abort();
    }
    for (const key of this.activeAborts.keys()) { releaseChatActivity(`graph:${ key }`); agentJobProvider.workSleepPrevention.chatRunEnded(key); }
    this.activeAborts.clear();
    this.suspendedRuns.clear();
    this.pendingSleepResumes.clear();
    this.resumeContexts.clear();
    for (const [, record] of this.conversationContainers) {
      clearTimeout(record.idleTimer);
      record.lifecycle.close('service-dispose', 'BackendGraphWebSocketService.dispose')
        .catch(error => console.warn('[BackendGraphWS] Failed to close conversation container:', error));
    }
    this.conversationContainers.clear();
    this.subscribedChannels.clear();
  }
  /** Stamp only runs actually in flight when macOS suspends. */
  handleSuspend(): void {
    this.suspendedSinceLastRecovery = true;
    this.suspendedRuns = new Set(this.activeAborts.keys()); this.hiddenWorkerWakeRecovery.suspend();
    console.log(`[BackendGraphWS] System suspending with ${ this.suspendedRuns.size } in-flight chat run(s)`);
  }

  /**
   * Wake recovery. Snapshot the threads whose runs crossed sleep BEFORE
   * reinitialize(): dispose() aborts every in-flight run (their LLM sockets
   * died while the Mac slept) and clears the resume bookkeeping, so reading
   * it afterwards would find nothing and the tabs would stay stopped.
   * Then re-subscribe and send each interrupted thread a continue.
   */
  async waitForStartupRecovery(): Promise<void> {
    await this.startupRecoveryStarted;
    await this.waitForStartupWorkflowGate();
  }

  private waitForStartupWorkflowGate(): Promise<void> {
    if (this.startupWorkflowGatePromise) return this.startupWorkflowGatePromise;
    this.startupWorkflowGatePromise = new Promise<void>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout>;
      const readinessAbort = new AbortController();
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        readinessAbort.abort();
        this.recoveryAbort.signal.removeEventListener('abort', finish);
        resolve();
      };
      timer = setTimeout(finish, 60_000);
      timer.unref?.();
      this.recoveryAbort.signal.addEventListener('abort', finish, { once: true });
      if (this.recoveryAbort.signal.aborted) finish();
      this.startupResumeStageDrain.then(finish);
      // A readiness callback means agent execution is unavailable right now;
      // scheduled workflows must still initialize instead of waiting for it.
      void waitForAutomaticAgentExecution(readinessAbort.signal, () => finish()).catch(() => {
        if (this.recoveryAbort.signal.aborted) finish();
      });
    });
    return this.startupWorkflowGatePromise;
  }

  private markStartupResumeStageDrained(): void {
    this.resolveStartupResumeStageDrain();
  }

  /** Runs only non-destructive connectivity work (used by screen unlock). */
  runConnectivityRecovery(tasks: RecoveryTask[]): Promise<void> {
    return this.recoveryScheduler.runStage({ name: 'connectivity', tasks, concurrency: 1 });
  }

  runStartupWorkflowInitialization(): Promise<void> {
    if (this.startupWorkflowInitialization) return this.startupWorkflowInitialization;
    this.startupWorkflowInitialization = this.workflowRecoveryScheduler.runStage({
      name: 'workflow',
      concurrency: 1,
      tasks: [{
        id: 'workflow:startup-catch-up',
        run: async() => {
          const { getWorkflowSchedulerService } = await import('./WorkflowSchedulerService');
          await getWorkflowSchedulerService().initialize();
        },
      }],
    });
    return this.startupWorkflowInitialization;
  }

  handleResume(options: {
    connectivityTasks?: RecoveryTask[];
    resumeTasks?: RecoveryTask[];
    workflowTask?: RecoveryTask;
  } = {}): Promise<void> {
    const wakeRecoverySequence = ++this.wakeRecoverySequence;
    const reinitializeAfterSuspend = this.suspendedSinceLastRecovery;
    this.suspendedSinceLastRecovery = false;
    const interrupted = [...this.suspendedRuns]
      .map(key => this.resumeContexts.get(key))
      .filter((context): context is NonNullable<typeof context> => !!context);
    this.suspendedRuns.clear();
    if (interrupted.length) console.log(`[BackendGraphWS] Continuing ${ interrupted.length } chat thread(s) interrupted by system sleep`);
    let releaseResumeDispatch!: () => void;
    const resumeDispatchReady = new Promise<void>(resolve => { releaseResumeDispatch = resolve });
    const chatTasks: RecoveryTask[] = [...interrupted].reverse().map((context, index) => {
      const key = this.abortKey(context.channelId, context.threadId);
      return {
        id: `chat:${ context.threadId }:r${ ++this.sleepResumeSequence }`,
        priority: Number.MAX_SAFE_INTEGER - index,
        run: async() => {
          // Reinitialize disposes old bookkeeping. Publish this marker only
          // after connectivity has completed, or dispose() erases the queue.
          await resumeDispatchReady;
          if (this.pendingSleepResumes.get(key) !== context) return;
          await new Promise<void>(resolve => setTimeout(resolve, RESUME_CONTINUE_DELAY_MS));
          if (this.pendingSleepResumes.get(key) !== context) return;
          const receipt = await this.awaitRecoveryDispatchAcceptance(key, () => this.dispatchToAgent(
            context.channelId, context.triggerType,
            'Continue from where you stopped after the computer resumed. Preserve and process any queued messages.',
            context.threadId, context.scopedWorkflowId, context.overrideAgentId, context.inputSource,
            { source: 'system_resume', inputSource: 'system' },
          ));
          if (receipt === 'deferred') throw new Error('Interrupted chat recovery dispatch deferred');
          if (receipt === 'failed') {
            if (this.pendingSleepResumes.get(key) === context) this.pendingSleepResumes.delete(key);
            console.warn(`[BackendGraphWS] Interrupted chat recovery dispatch failed for ${ context.threadId }; not replaying it.`);
            return;
          }
          if (receipt === 'handed-off') {
            if (this.pendingSleepResumes.get(key) === context) this.pendingSleepResumes.delete(key);
            console.warn(`[BackendGraphWS] Interrupted chat recovery dispatch handed off after the ${ RECOVERY_DISPATCH_ACCEPTANCE_TIMEOUT_MS }ms acceptance limit for ${ context.threadId }; not replaying it.`);
            return;
          }
          if (this.pendingSleepResumes.get(key) === context) this.pendingSleepResumes.delete(key);
        },
        onExhausted: () => {
          if (this.pendingSleepResumes.get(key) === context) this.pendingSleepResumes.delete(key);
        },
      };
    });
    const previousRecovery = this.wakeRecoveryPromise;
    // resume() flips awake and wakes suspended waiters synchronously. Its
    // barrier keeps any queued redispatch behind socket re-subscription.
    const resumePromise = this.hiddenWorkerWakeRecovery.resume(chatTasks, resumeDispatchReady);
    const recovery = (async(): Promise<void> => {
      try {
        const connectivityTasks: RecoveryTask[] = [
          ...(reinitializeAfterSuspend ? [{ id: `backend-graph:socket:${ wakeRecoverySequence }`, run: () => this.reinitialize() }] : []),
          ...(options.connectivityTasks ?? []).map(task => ({ ...task, id: `${ task.id }:wake${ wakeRecoverySequence }` })),
        ];
        await this.recoveryScheduler.runStage({ name: 'connectivity', tasks: connectivityTasks, concurrency: 1 });
      } finally {
        for (const context of interrupted) {
          this.pendingSleepResumes.set(this.abortKey(context.channelId, context.threadId), context);
        }
        releaseResumeDispatch();
      }
      const systemResumePromise = options.resumeTasks?.length
        ? this.workflowRecoveryScheduler.runStage({
          name: 'workflow',
          concurrency: 1,
          tasks: options.resumeTasks.map(task => ({ ...task, id: `${ task.id }:wake${ wakeRecoverySequence }` })),
        })
        : Promise.resolve();
      // A readiness wait can outlive the 60s dispatch handoff. Keep workflow
      // catch-up in its own lane, gated only by startup drain/readiness/timeout.
      const workflowCatchUpPromise = options.workflowTask
        ? this.waitForStartupWorkflowGate()
          .then(() => this.startupWorkflowInitialization ?? Promise.resolve())
          .then(() => this.workflowRecoveryScheduler.runStage({
            name: 'workflow',
            concurrency: 1,
            tasks: [{ ...options.workflowTask!, id: `${ options.workflowTask!.id }:wake${ wakeRecoverySequence }` }],
          }))
        : Promise.resolve();
      await Promise.all([resumePromise, systemResumePromise, workflowCatchUpPromise]);
    })();
    const joinedRecovery = previousRecovery
      ? Promise.allSettled([previousRecovery, recovery]).then(results => {
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      })
      : recovery;
    const tracked = joinedRecovery.finally(() => {
      if (this.wakeRecoveryPromise === tracked) this.wakeRecoveryPromise = undefined;
    });
    this.wakeRecoveryPromise = tracked;
    return tracked;
  }
  private async conversationContainer(
    channelId: string,
    threadId: string,
    provider: string,
    state: AgentGraphState,
    recoveryCliSnapshot?: import('@pkg/shared/providerCliSelection').ProviderCliSnapshot,
  ): Promise<import('./AgentContainerLauncher').AgentContainerLifecycle> {
    const key = threadId;
    const agentId = String((state.metadata as any).agentId ?? state.metadata.wsChannel ?? '');
    for (;;) {
      const existing = this.conversationContainers.get(key);
      if (existing && !existing.lifecycle.closed && existing.agentId !== agentId && this.hasActiveRunOnAnotherChannel(channelId, threadId)) {
        // Do not kill or lend another agent's lifecycle to a parallel channel turn.
        // Wait outside the creation lock so the existing run can still reacquire its container.
        await this.waitForOtherChannelRun(channelId, threadId);
        continue;
      }
      const starting = this.conversationContainerStarts.get(key);
      if (starting) {
        // A cross-agent replacement may be waiting for another channel's active turn.
        // Let that turn keep using its own lifecycle while the new agent waits.
        if (existing && !existing.lifecycle.closed && existing.agentId === agentId &&
            [...this.activeAborts.keys()].some(activeKey => activeKey.endsWith(`|${ threadId }`))) {
          return existing.lifecycle;
        }
        await starting.catch(() => undefined);
        continue;
      }
      const start = this.createOrReuseConversationContainer(channelId, threadId, provider, state, key, recoveryCliSnapshot);
      this.conversationContainerStarts.set(key, start);
      try {
        return await start;
      } catch (error) {
        if (error instanceof ConversationContainerBusyError) continue;
        throw error;
      } finally {
        if (this.conversationContainerStarts.get(key) === start) this.conversationContainerStarts.delete(key);
      }
    }
  }

  private async createOrReuseConversationContainer(
    channelId: string, threadId: string, provider: string, state: AgentGraphState, key: string,
    recoveryCliSnapshot?: import('@pkg/shared/providerCliSelection').ProviderCliSnapshot,
  ): Promise<import('./AgentContainerLauncher').AgentContainerLifecycle> {
    const existing = this.conversationContainers.get(key);
    const metadata = state.metadata as any;
    const route = !metadata.workerModelChatOverride && metadata.workerModelRoute;
    let providerCliSnapshot = recoveryCliSnapshot;
    const delegatedJobId = metadata.delegatedJobId ?? metadata.workerModelTask?.jobId;
    const recordedTaskIndex = Number.isInteger(metadata.delegatedTaskIndex)
      ? Number(metadata.delegatedTaskIndex)
      : (Number.isInteger(metadata.workerModelTask?.taskIndex) ? Number(metadata.workerModelTask.taskIndex) : undefined);
    let delegatedTaskIndex = recordedTaskIndex;
    let workspacePath: string | undefined;
    let recoverExistingWorkspace = false;
    let evictDuplicateOnResume = false;
    let persistenceKey = conversationPersistenceKey(channelId, threadId, state);
    if (delegatedJobId) {
      const { getJob } = await import('../tools/agents/jobRegistry');
      const job = await getJob(String(delegatedJobId));
      if (!job) throw new Error(`Delegated job ${ String(delegatedJobId) } is no longer available`);
      if (delegatedTaskIndex === undefined) {
        const matchingTaskIndexes = job.tasks.flatMap((task, index) => task.threadId === threadId ? [index] : []);
        if (matchingTaskIndexes.length === 1) delegatedTaskIndex = matchingTaskIndexes[0];
      }
      if (!Number.isInteger(delegatedTaskIndex) || delegatedTaskIndex! < 0) {
        throw new Error(`Delegated thread ${ threadId } does not match a saved task in job ${ String(delegatedJobId) }`);
      }
      const task = job.tasks[delegatedTaskIndex!];
      if (!task || task.threadId !== threadId) {
        throw new Error(`Delegated thread ${ threadId } does not match a saved task in job ${ String(delegatedJobId) }`);
      }
      providerCliSnapshot ??= task?.providerCliSnapshot;
      workspacePath = task?.workspacePath;
      const hiddenTask = (task.visibility ?? job.visibility ?? 'hidden') !== 'tab';
      persistenceKey = conversationPersistenceKey(channelId, threadId, state, hiddenTask ? 'hidden' : 'tab');
      // A hidden task woken with no in-process runner (after a restart, or a
      // rehydrated parked task) holds the dormant wake claim, so this turn is
      // its only owner: a matching container still running is a stray left by
      // a dead process (or an earlier turn) and is evicted, not fatal (G3).
      const dormantOwner = hiddenTask && agentJobLifecycle.isDormantWakeTurn(String(delegatedJobId), delegatedTaskIndex!)
        && !agentJobLifecycle.isRunnerOwned(threadId);
      recoverExistingWorkspace = Boolean((workspacePath && (task?.status === 'parked' || metadata.containerPersistenceKey)) || dormantOwner);
      evictDuplicateOnResume = dormantOwner;
    } else {
      // Ordinary conversation containers always have a stable persistence key.
      // Recreated chats should inventory their retained container so idle close
      // and app restart reuse its workspace instead of orphaning it.
      recoverExistingWorkspace = Boolean(persistenceKey);
      if (!providerCliSnapshot) {
        // Ordinary chats capture the approved selection once per root container.
        // A vanished container passes its captured snapshot through recovery; an
        // existing lifecycle keeps its own snapshot even when settings change.
        providerCliSnapshot = recoveryCliSnapshot ?? existing?.providerCliSnapshot;
        if (!providerCliSnapshot && !existing && !recoveryCliSnapshot) {
          const { captureProviderCliSnapshot } = await import('../../backend/providerCliUpdates');
          providerCliSnapshot = await captureProviderCliSnapshot();
        }
      }
    }
    let workerMappingKey = JSON.stringify([route ? [route.slug, route.revision, route.connections] : null, providerCliSnapshot ?? null]);
    const model = state.metadata.agent?.model;
    // The container's capability token, Files actor and runtime binding all
    // carry the agent it was built for (AgentContainerLauncher), so it is
    // never handed to a different agent, not even mid-turn.
    const agentId = String((state.metadata as any).agentId ?? state.metadata.wsChannel ?? '');
    // A lifecycle that aborted or closed (container died, secrets were wiped, capability renewal
    // failed) is dead for good. Reusing it failed every later message in the thread; rebuild it.
    // The conversation itself survives: its workspace and provider homes live on the data disk.
    // While a turn is in flight the container is in use, and a provider fallback (Claude to Codex)
    // or model switch inside that turn must reuse it: recreating it removed the container under the
    // running turn ("No such container"). Both providers' homes are mounted in every container.
    const inUse = [...this.activeAborts.keys()].some(activeKey => activeKey.endsWith(`|${ threadId }`));
    // Compare what the container's provider bridge actually pins: slot aliases
    // ('primary', …) pin nothing, while 'fast' pins the resolved light model.
    const pinned = (value: string | undefined) => cliPinnedModelId(provider, value);
    if (existing && existing.workerMappingKey === workerMappingKey && !existing.lifecycle.closed && existing.agentId === agentId && ((existing.provider === provider && pinned(existing.model) === pinned(model)) || inUse)) {
      clearTimeout(existing.idleTimer);
      return existing.lifecycle;
    }
    if (existing) {
      if (existing.agentId !== agentId && this.hasActiveRunOnAnotherChannel(channelId, threadId)) {
        throw new ConversationContainerBusyError();
      }
      clearTimeout(existing.idleTimer);
      await existing.lifecycle.close(existing.agentId === agentId ? 'provider-or-model-switch' : 'agent-switch', 'BackendGraphWebSocketService.conversationContainer')
        .catch(error => console.warn('[BackendGraphWS] Failed to close dead conversation container:', error));
      this.conversationContainers.delete(key);
    }
    // Closing an idle or switched ordinary root is a new container launch, so
    // it adopts the current approved CLI selection. Recovery is the exception:
    // it must retain the vanished root's snapshot.
    if (!delegatedJobId && !recoveryCliSnapshot && existing) {
      const { captureProviderCliSnapshot } = await import('../../backend/providerCliUpdates');
      providerCliSnapshot = await captureProviderCliSnapshot();
      workerMappingKey = JSON.stringify([route ? [route.slug, route.revision, route.connections] : null, providerCliSnapshot]);
    }
    const { createAgentContainerLifecycle } = await import('./AgentContainerLauncher');
    const lifecycle = await createAgentContainerLifecycle({
      kind: delegatedJobId ? 'delegated' : 'chat',
      jobId: delegatedJobId ? String(delegatedJobId) : `chat-${ threadId }`,
      taskIndex: delegatedJobId ? delegatedTaskIndex! : 0,
      provider,
      model, state, providerCliSnapshot, workspacePath,
      recoverExistingWorkspace,
      evictDuplicateOnResume,
      legacyConversationJobId: delegatedJobId ? `chat-${ threadId }` : undefined,
      persistenceKey,
    });
    const idleTimer = this.armConversationIdle(key, lifecycle);
    this.conversationContainers.set(key, { provider, model, agentId, lifecycle, idleTimer, workerMappingKey, providerCliSnapshot });
    return lifecycle;
  }

  private async recoverConversationContainer(
    channelId: string,
    threadId: string,
    provider: string,
    state: AgentGraphState,
    lost: import('./AgentContainerLauncher').AgentContainerLifecycle,
  ): Promise<import('./AgentContainerLauncher').AgentContainerLifecycle> {
    const key = threadId;
    const current = this.conversationContainers.get(key);
    const recoveryCliSnapshot = current?.lifecycle === lost ? current.providerCliSnapshot : undefined;
    // The vanished root's CLI snapshot stays a live cache owner until its
    // replacement container exists, so a prune cannot remove it in between.
    const { providerCliCacheRuntime } = await import('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime');
    const recoveryHold = providerCliCacheRuntime.liveSnapshots.hold(recoveryCliSnapshot);
    try {
      if (current?.lifecycle === lost) {
        clearTimeout(current.idleTimer);
        this.conversationContainers.delete(key);
      }
      await lost.close('container-disappeared', 'BackendGraphWebSocketService.recoverConversationContainer')
        .catch(error => console.warn('[BackendGraphWS] Failed to close vanished conversation container:', error));
      console.warn(`[BackendGraphWS] Rebuilding vanished conversation container for ${ key }; retrying the same provider`);
      return await this.conversationContainer(channelId, threadId, provider, state, recoveryCliSnapshot);
    } finally {
      recoveryHold.release();
    }
  }

  /**
   * Tear down and re-establish all WebSocket channel subscriptions.
   * Called after system resume to ensure the backend graph executor
   * re-registers its message handlers on the freshly reconnected sockets.
   */
  reinitialize(): void {
    console.log('[BackendGraphWS] reinitialize — re-subscribing to all channels after system resume');
    const queuedSleepResumes = [...this.pendingSleepResumes];
    this.dispose();
    for (const [key, context] of queuedSleepResumes) this.pendingSleepResumes.set(key, context);
    this.initialize(false);
    this.retryDecisionAnswers();
  }

  /**
   * The parked quota context for a thread whose last turn was refused by the
   * provider gate, or undefined. Threads without a recorded refusal return
   * synchronously, so normal dispatch timing is unchanged, and a failure to
   * start the quota services never blocks or breaks a dispatch.
   */
  private ensureQuotaWaitPolicy(): QuotaWaitParkingPolicy {
    // Services are best-effort background work: notifier/DB startup must not
    // hold a dispatch that can be checked synchronously against the gate.
    try {
      void this.startQuotaWaitHandling().catch(() => undefined);
    } catch {
      // The gate itself is still shared and persisted; check it directly.
    }
    return this.quotaWaitPolicy ??= new QuotaWaitParkingPolicy(ProviderQuotaGateHolder.shared());
  }

  private async parkQuotaWaitTurn(params: {
    state: AgentGraphState;
    channelId: string;
    threadId: string;
    agentId: string;
    quotaWait: QuotaWaitContext;
    policy: QuotaWaitParkingPolicy;
    parkedIdentity: Awaited<ReturnType<typeof parkedAgentRehydrator.resolve>>;
    heartbeat: ChatHeartbeatDeliveryOptions | undefined;
    turnCompletions: PendingCompletion[];
    completionConsumption: CompletionConsumptionRecorder;
    emitGraphComplete: boolean;
  }): Promise<void> {
    const {
      state, channelId, threadId, agentId, quotaWait, policy,
      parkedIdentity, heartbeat, turnCompletions, completionConsumption, emitGraphComplete,
    } = params;
    const { isNewEpisode } = policy.recordWaitState(state, quotaWait);
    const statusText = quotaWait.statusText;
    state.metadata.cycleComplete = true;
    state.metadata.waitingForUser = !parkedIdentity && !(state.metadata as any).isSubAgent;
    if (isNewEpisode) {
      state.messages.push({ role: 'assistant', content: statusText, metadata: {
        nodeId: 'agent', kind: 'quota_wait', timestamp: Date.now(),
      } } as any);
      this.emitMessage(channelId, 'assistant_message', {
        content: statusText, role: 'assistant', kind: 'notice', thread_id: threadId,
        ...(emitGraphComplete ? { runEnded: true } : {}),
      });
    } else if (!quotaWait.quiet && parkedIdentity && !heartbeat) {
      const stillWaiting = policy.statusText(quotaWait, true);
      state.messages.push({ role: 'assistant', content: stillWaiting, metadata: {
        nodeId: 'agent', kind: 'quota_wait', timestamp: Date.now(),
      } } as any);
      this.emitMessage(channelId, 'assistant_message', {
        content: stillWaiting, role: 'assistant', kind: 'notice', thread_id: threadId,
        ...(emitGraphComplete ? { runEnded: true } : {}),
      });
    }
    if (emitGraphComplete) {
      this.emitMessage(channelId, 'transfer_data', {
        role: 'system', content: 'graph_execution_complete', stopReason: null,
        waitingForUser: Boolean(state.metadata.waitingForUser), thread_id: threadId,
      });
    }
    if (parkedIdentity) {
      await agentWaitProvider.parking.park(parkedIdentity.job.jobId, parkedIdentity.taskIndex, policy.waitRequest(quotaWait));
    } else if (!heartbeat && !(state.metadata as any).isSubAgent) {
      const chats = this.quotaWaitChatQueue ??= new QuotaWaitChatQueue(SullaSettingsModel);
      await chats.enqueue({
        providerId: quotaWait.providerId, ...(quotaWait.accountRef ? { accountRef: quotaWait.accountRef } : {}),
        channel: channelId, threadId, agentId,
      });
    }
    // The durable quota queue (or parked-agent waiter) owns this continuation
    // once parking succeeds. Save the transcript first so a restart can resume
    // from the same state if marker settlement fails.
    let transcriptSaved = false;
    try {
      await saveThreadState(state);
      transcriptSaved = true;
    } catch (error) {
      // Keep the marker recoverable; the enclosing turn's final checkpoint
      // gets another chance to persist the quota handoff.
      console.error(`[BackendGraphWS] Failed to save quota-wait state for thread ${ threadId }:`, error);
    }
    if (transcriptSaved) {
      const pendingTurnIds = this.consumedPendingUserTurnIds(state);
      if (pendingTurnIds.length) {
        await this.pendingChatTurnRepository?.completeConsumed(
          channelId, threadId, pendingTurnIds, this.pendingChatTurnOwnerId,
        ).catch(error => console.warn(`[BackendGraphWS] Could not settle quota-parked pending user turns for thread ${ threadId }:`, error?.name ?? 'unknown error'));
      }
    }
    for (const entry of turnCompletions) {
      if (CompletionKey.isTaskCompletion(entry)) {
        await agentJobProvider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now());
      }
      await agentJobProvider.completionAcknowledgements.acknowledge(entry);
      completionConsumption.confirmConsumed([entry]);
    }
    completionConsumption.confirmSeen();
  }

  private async recordedQuotaWait(state: { metadata?: Record<string, unknown> } | undefined) {
    if (!state?.metadata?.quotaWait) return undefined;
    return this.ensureQuotaWaitPolicy().checkRecordedWait(state);
  }

  private startQuotaWaitHandling(): Promise<void> {
    if (this.quotaWaitHandling) return this.quotaWaitHandling;
    this.quotaWaitHandling = (async() => {
      // Configure the shared gate before any quota policy calls shared(); the
      // userData-backed store is what makes waits survive app restarts.
      // Startup (sulla.ts) configures the persistent store; shared() returns
      // that gate, or an in-memory one that adopts the store when startup runs.
      const gate = ProviderQuotaGateHolder.shared();
      const chats = this.quotaWaitChatQueue ??= new QuotaWaitChatQueue(SullaSettingsModel);
      const policy = this.quotaWaitPolicy ??= new QuotaWaitParkingPolicy(gate);
      const resume = this.quotaWaitResume ??= new QuotaWaitResumeCoordinator(gate, chats, {
        liveJobs: () => agentJobProvider.jobs.liveJobs(),
        cancelWait: (jobId, taskIndex) => agentWaitProvider.cancel(jobId, taskIndex),
        wakeTask: target => this.wakeParkedAgent(target.channel, target.threadId,
          `[Provider quota cleared] Resume this task now.`, target.agentId,
          { jobId: target.jobId, taskIndex: target.taskIndex, source: 'provider_quota_cleared' }),
        retryTask: async target => {
          const { getJob } = await import('../tools/agents/jobRegistry');
          const task = (await getJob(target.jobId))?.tasks[target.taskIndex];
          if (task?.status !== 'parked') return;
          await agentWaitProvider.parking.park(target.jobId, target.taskIndex,
            AgentWaitRequest.create(60, target.waitReason || 'Provider quota wait cleared; retrying the wake.'));
        },
        wakeChat: async target => {
          const receipt = await this.dispatchToAgent(target.channel,
            target.channel === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop',
            '[Provider quota cleared] Resume the queued conversation input.', target.threadId,
            undefined, target.agentId, 'system', { source: 'provider_quota_resume' });
          return receipt === 'accepted';
        },
        ready: () => waitForAutomaticAgentExecution(this.recoveryAbort.signal),
        pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
      });
      const { decisionService } = await import('./DecisionService');
      const notifier = this.quotaWaitNotifier ??= new QuotaWaitNotifier(
        gate,
        decisionService,
        () => this.quotaNoticeTarget(),
        (providerId, accountRef) => this.countQuotaWaitAgents(providerId, accountRef),
        (message, error) => console.warn(message, error),
        {
          resolveAccountKey: (providerId, accountRef) => policy.resolveAccountKey(providerId).then(key => {
            if (!accountRef) return key;
            return new QuotaGateKey().accountRef(key) === accountRef ? key : undefined;
          }),
          switchAgents: (providerId, accountRef) => this.switchQuotaWaitAgents(providerId, accountRef),
          resumeSwitched: (providerId, accountRef) => resume.resumeSwitched(providerId, accountRef),
          reportAction: message => this.reportQuotaAction(message),
        },
        SullaSettingsModel,
      );
      this.startQuotaWaitService('notifier', () => notifier.start());
      this.startQuotaWaitService('resume', () => resume.start());
    })().catch(error => {
      this.quotaWaitHandling = undefined;
      this.scheduleQuotaWaitServiceRetry('setup', () => this.startQuotaWaitHandling(), error);
    });
    return this.quotaWaitHandling;
  }

  private startQuotaWaitService(name: string, start: () => Promise<void>): void {
    const retry = this.quotaWaitServiceRetries.get(name);
    if (retry) clearTimeout(retry);
    this.quotaWaitServiceRetries.delete(name);
    void start().catch(error => this.scheduleQuotaWaitServiceRetry(name, start, error));
  }

  private scheduleQuotaWaitServiceRetry(name: string, start: () => Promise<void>, error: unknown): void {
    console.warn(`[BackendGraphWS] Quota-wait ${ name } initialization failed; retrying in 5 seconds.`, error);
    if (this.quotaWaitServiceRetries.has(name)) return;
    const retry = setTimeout(() => {
      this.quotaWaitServiceRetries.delete(name);
      this.startQuotaWaitService(name, start);
    }, 5_000);
    retry.unref?.();
    this.quotaWaitServiceRetries.set(name, retry);
  }

  private async quotaNoticeTarget(): Promise<{ conversationId: string; channel: string } | undefined> {
    const repository = new A2aVisibleThreadRepository(SullaSettingsModel);
    const remembered = await repository.defaultSullaChatThread();
    const threadId = remembered || GraphRegistry.findThreadByChannel(SULLA_DESKTOP_CHANNEL_ID);
    return threadId ? { conversationId: threadId, channel: SULLA_DESKTOP_CHANNEL_ID } : undefined;
  }

  private async countQuotaWaitAgents(providerId: string, accountRef?: string): Promise<number> {
    const provider = providerId.toLowerCase();
    const keys = new QuotaGateKey();
    const seen = new Set<string>();
    const jobs = await agentJobProvider.jobs.liveJobs();
    for (const job of jobs) for (const task of job.tasks) {
      if (!['queued', 'running', 'parked', 'blocked'].includes(task.status)) continue;
      const route = task.workerModelRoute;
      const selected = route?.candidates?.[route.selected ?? 0];
      const taskProvider = String(task.modelOverride?.provider || selected?.provider || task.provider || task.inheritedModel?.provider || '').toLowerCase();
      if (taskProvider !== provider) continue;
      const account = task.modelOverride?.connections?.[provider] || route?.connections?.[provider];
      if (accountRef && keys.accountRef(account) !== accountRef) continue;
      seen.add(task.threadId || `${job.jobId}#${job.tasks.indexOf(task)}`);
    }
    for (const chat of await this.quotaWaitChatQueue?.pending() ?? []) {
      if (chat.providerId.toLowerCase() === provider && (!accountRef || chat.accountRef === accountRef)) seen.add(chat.threadId);
    }
    return Math.max(1, seen.size);
  }

  private async alternativeQuotaModel(providerId: string): Promise<{ provider: string; model: string; effort?: string } | undefined> {
    const blocked = providerId.toLowerCase();
    const { modelRouter } = await import('../languagemodels/modelRouter');
    const preferred = (await modelRouter.resolve('agents').catch(() => []))
      .filter(candidate => candidate.provider.toLowerCase() !== blocked);
    const sort = (candidates: Array<{ provider: string; model: string; effort?: string }>) => candidates.sort((left, right) =>
      Number(right.provider === 'claude-code') - Number(left.provider === 'claude-code'));
    if (preferred.length) return sort(preferred)[0];
    const providers = await modelRouter.providerInfo();
    for (const provider of providers.filter(row => row.connected && row.id.toLowerCase() !== blocked)
      .sort((left, right) => Number(right.id === 'claude-code') - Number(left.id === 'claude-code'))) {
      for (const model of provider.models.filter(row => !row.unverified && row.id !== provider.id)) {
        try {
          return (await modelRouter.resolve('agents', { mode: 'pin', provider: provider.id, model: model.id }))[0];
        } catch { /* Keep looking for an already-connected, validated alternative. */ }
      }
    }
    return undefined;
  }

  private async quotaRoute(agentId: string, route: any, candidate: { provider: string; model: string; effort?: string }): Promise<any> {
    const selected = route?.candidates?.findIndex((row: any, index: number) => index >= (route.selected ?? 0)
      && String(row.provider).toLowerCase() === candidate.provider.toLowerCase() && row.model === candidate.model);
    if (route && selected !== undefined && selected >= 0) return { ...route, selected };
    const connections = await workerModelRouting.subscriptionConnections([candidate]);
    return {
      ...(route ?? {}), version: 1, slug: route?.slug || agentId, agentId: route?.agentId || agentId,
      revision: route?.revision || 1, candidates: [candidate], connections, selected: 0, requestedModel: candidate,
      modelTiers: undefined, candidateTiers: undefined,
    };
  }

  private async switchQuotaWaitAgents(providerId: string, accountRef?: string): Promise<{ count: number; providerId?: string }> {
    const alternative = await this.alternativeQuotaModel(providerId);
    if (!alternative) return { count: 0 };
    const provider = providerId.toLowerCase();
    const keys = new QuotaGateKey();
    let count = 0;
    for (const job of await agentJobProvider.jobs.liveJobs()) {
      for (let taskIndex = 0; taskIndex < job.tasks.length; taskIndex++) {
        const task = job.tasks[taskIndex];
        if (!['queued', 'running', 'parked', 'blocked'].includes(task.status)) continue;
        const route = task.workerModelRoute;
        const selected = route?.candidates?.[route.selected ?? 0];
        const taskProvider = String(task.modelOverride?.provider || selected?.provider || task.provider || task.inheritedModel?.provider || '').toLowerCase();
        if (taskProvider !== provider) continue;
        const account = task.modelOverride?.connections?.[provider] || route?.connections?.[provider];
        if (accountRef && keys.accountRef(account) !== accountRef) continue;
        const switchedRoute = await this.quotaRoute(task.agentId, route, alternative).catch(() => undefined);
        if (!switchedRoute) continue;
        const updated = await agentJobProvider.states.mutateJob(job.jobId, current => {
          const currentTask = current.tasks[taskIndex];
          if (!currentTask || !['queued', 'running', 'parked', 'blocked'].includes(currentTask.status)) return undefined;
          const tasks = current.tasks.map((row, index) => index === taskIndex ? {
            ...row, workerModelRoute: switchedRoute, provider: undefined, model: undefined, effort: undefined,
            modelOverride: undefined, inheritedModel: undefined, providerCliSnapshot: undefined,
            modelDecision: { requested: { provider: alternative.provider, model: alternative.model, ...(alternative.effort ? { effort: alternative.effort } : {}) }, ran: null, step: 'agent-mapping' as const },
          } : row);
          return { ...current, tasks };
        });
        if (!updated) continue;
        count++;
        if (task.threadId) {
          const state = GraphRegistry.get(task.threadId)?.state ?? await loadThreadState(task.threadId).catch(() => undefined);
          if (state) {
            const metadata = state.metadata as any;
            metadata.workerModelRoute = switchedRoute;
            metadata.modelDecision = { requested: { provider: alternative.provider, model: alternative.model, ...(alternative.effort ? { effort: alternative.effort } : {}) }, ran: null, step: 'agent-mapping' };
            metadata.agent = { ...(metadata.agent ?? {}), provider: alternative.provider, model: alternative.model, ...(alternative.effort ? { effort: alternative.effort } : {}) };
            delete metadata.modelOverride;
            await saveThreadState(state);
          }
        }
      }
    }
    for (const chat of await this.quotaWaitChatQueue?.pending() ?? []) {
      if (chat.providerId.toLowerCase() !== provider || (accountRef && chat.accountRef !== accountRef)) continue;
      const state = GraphRegistry.get(chat.threadId)?.state ?? await loadThreadState(chat.threadId).catch(() => undefined);
      if (!state) continue;
      const route = (state.metadata as any).workerModelRoute;
      const switchedRoute = route ? await this.quotaRoute(chat.agentId || resolveAgentIdentity(state.metadata), route, alternative).catch(() => undefined) : undefined;
      if (switchedRoute) (state.metadata as any).workerModelRoute = switchedRoute;
      else delete (state.metadata as any).workerModelRoute;
      (state.metadata as any).agent = { ...((state.metadata as any).agent ?? {}), provider: alternative.provider, model: alternative.model, ...(alternative.effort ? { effort: alternative.effort } : {}) };
      delete (state.metadata as any).modelChoice;
      delete (state.metadata as any).modelOverride;
      await saveThreadState(state);
      count++;
    }
    return { count, providerId: alternative.provider };
  }

  private async reportQuotaAction(message: string): Promise<void> {
    const target = await this.quotaNoticeTarget();
    if (!target) { console.info(`[BackendGraphWS] ${message}`); return; }
    this.emitMessage(target.channel, 'assistant_message', { content: message, role: 'assistant', thread_id: target.conversationId, kind: 'notice' });
  }

  /**
   * Boot-time quota recovery runs only after automatic agent execution is
   * released and only when there is quota work to recover (a live wait or a
   * queued chat input). Ordinary boots and heartbeat restarts therefore keep
   * their original wake timing, and parked tasks still have their own wake
   * timer as a fallback.
   */
  private async reconcileQuotaWaitsAtBoot(): Promise<void> {
    try {
      await waitForAutomaticAgentExecution(this.recoveryAbort.signal);
      const gate = ProviderQuotaGateHolder.shared();
      await gate.init();
      const chats = this.quotaWaitChatQueue ??= new QuotaWaitChatQueue(SullaSettingsModel);
      const hasQuotaWork = gate.activeEntries().length > 0 || (await chats.pending()).length > 0;
      if (!hasQuotaWork) return;
      await this.startQuotaWaitHandling();
      await this.quotaWaitResume?.reconcilePendingWaits();
    } catch {
      // Recovery is best effort; the gate still refuses blocked runs at the chokepoint.
    }
  }

  private initialize(recover = true): void {
    this.parentLifecycleNotices.start();
    void this.reconcileQuotaWaitsAtBoot();
    const subscriptionGeneration = this.decisionAnswerGeneration;
    import('./DecisionService').then(({ decisionService }) => {
      if (subscriptionGeneration !== this.decisionAnswerGeneration) return;
      const workflowResumer = new WorkflowDecisionResumer(new GraphRegistryWorkflowResumeThreads(), decisionService);
      this.unsubscribes.push(decisionService.subscribe(record => {
        // An answered workflow question resumes its workflow directly, without a chat message.
        // If the workflow is not loaded here, the answer stays queued and the mailbox wakes it.
        if (workflowResumer.accepts(record)) {
          void workflowResumer.handle(record)
            .catch(() => false)
            .then(owned => { if (!owned && record.answerDelivery === 'queued') this.retryDecisionAnswers() });
          return;
        }
        if (record.answerDelivery === 'queued') this.retryDecisionAnswers();
      }));
    });
    this.wsService.connect(SULLA_DESKTOP_CHANNEL_ID);
    const sullaUnsub = this.wsService.onMessage(SULLA_DESKTOP_CHANNEL_ID, (msg) => {
      this.handleChannelMessageSafely(SULLA_DESKTOP_CHANNEL_ID, 'sulla-desktop', msg);
    });
    if (sullaUnsub) this.unsubscribes.push(sullaUnsub);

    this.wsService.connect(HEARTBEAT_CHANNEL_ID);
    const heartbeatUnsub = this.wsService.onMessage(HEARTBEAT_CHANNEL_ID, (msg) => {
      this.handleChannelMessageSafely(HEARTBEAT_CHANNEL_ID, 'heartbeat', msg);
    });
    if (heartbeatUnsub) this.unsubscribes.push(heartbeatUnsub);

    // Mobile relay channel — messages forwarded from a paired mobile device
    // via DesktopRelayClient. Agent processing is identical to the desktop
    // UI channel (same trigger type, same AgentNode pipeline) so the XML
    // wrappers, tool execution, memory recall, etc. all apply uniformly.
    this.wsService.connect(MOBILE_RELAY_CHANNEL_ID);
    const mobileRelayUnsub = this.wsService.onMessage(MOBILE_RELAY_CHANNEL_ID, (msg) => {
      this.handleChannelMessageSafely(MOBILE_RELAY_CHANNEL_ID, 'sulla-desktop', msg);
    });
    if (mobileRelayUnsub) this.unsubscribes.push(mobileRelayUnsub);

    // Initialize calendar event channel
    this.wsService.connect(CALENDAR_CHANNEL_ID);
    const calendarUnsub = this.wsService.onMessage(CALENDAR_CHANNEL_ID, (msg) => {
      this.handleCalendarMessage(msg);
    });
    if (calendarUnsub) this.unsubscribes.push(calendarUnsub);

    // Track built-in channels
    this.subscribedChannels.add(SULLA_DESKTOP_CHANNEL_ID);
    this.subscribedChannels.add(HEARTBEAT_CHANNEL_ID);
    this.subscribedChannels.add(MOBILE_RELAY_CHANNEL_ID);
    this.subscribedChannels.add(CALENDAR_CHANNEL_ID);

    // Register agents in the active agents registry
    this.registerAgent(SULLA_DESKTOP_CHANNEL_ID, 'Sulla', 'Frontend chat agent').catch(err =>
      console.warn('[BackendGraphWS] Failed to register sulla-desktop agent:', err));
    this.registerAgent(HEARTBEAT_CHANNEL_ID, 'Heartbeat', 'Autonomous heartbeat agent').catch(err =>
      console.warn('[BackendGraphWS] Failed to register heartbeat agent:', err));
    this.registerAgent(MOBILE_RELAY_CHANNEL_ID, 'Sulla (Mobile)', 'Chat routed from paired mobile device').catch(err =>
      console.warn('[BackendGraphWS] Failed to register mobile-relay agent:', err));
    this.deregisterAgent('workbench').catch(err =>
      console.warn('[BackendGraphWS] Failed to clear retired agent registration:', err));

    if (recover && !this.recoveryStarted) {
      this.recoveryStarted = true;
      this.recoverWhenReady().catch(error => {
        if (error?.name !== 'AbortError') console.warn('[BackendGraphWS] Agent recovery failed:', error);
      });
      this.resolveStartupRecoveryStarted();
    } else if (!recover) {
      this.subscribeWhenReady().catch(error => {
        if (error?.name !== 'AbortError') console.warn('[BackendGraphWS] Channel resubscription failed:', error);
      });
    }
  }

  private async subscribeWhenReady(): Promise<void> {
    await agentExecutionReadiness.wait(this.recoveryAbort.signal);
    await this.subscribeToAgentChannels();
    // Resume re-arms lifecycle outbox timers and replays only lifecycle inbox
    // rows; the full inbox replay belongs to initial runtime recovery only.
    await this.parentLifecycleNotices.recover();
  }

  private async recoverWhenReady(): Promise<void> {
    let attempt = 0;
    for (;;) {
      try {
        await waitForAutomaticAgentExecution(this.recoveryAbort.signal);
        await this.recoverRuntimeWork();
        return;
      } catch (error: any) {
        if (error?.name === 'AbortError' || this.recoveryAbort.signal.aborted) return;
        const delayMs = await this.recoveryScheduler.waitBeforeRetry(attempt + 1);
        attempt++;
        console.warn(`[BackendGraphWS] Agent recovery retry ${ attempt } after ${ delayMs }ms:`, error);
      }
    }
  }

  private async recoverRuntimeWork(): Promise<void> {
    const { awaitAgentContainerRuntimeRehydration, probeAgentContainerRuntime } = await import('./AgentContainerRuntimeRegistry');
    let connectivityFailed = false;
    await this.recoveryScheduler.runStage({
      name: 'connectivity',
      concurrency: 1,
      tasks: [{
        id: 'backend-graph:startup-ready',
        run: async() => {
          await awaitAgentContainerRuntimeRehydration();
          await this.subscribeToAgentChannels();
        },
        onExhausted: () => { connectivityFailed = true; },
      }],
    });
    if (connectivityFailed) throw new Error('Backend graph startup readiness could not be restored');
    await agentWaitProvider.scheduler.start();
    // Provider import and heartbeat storage can wait on vault/DB initialization; neither may gate job recovery.
    void import('../app/Providers/ChatHeartbeatServiceProvider')
      .then(({ chatHeartbeatProvider }) => chatHeartbeatProvider.rehydrateJobHeartbeats())
      .catch(error => console.warn('[BackendGraphWS] Job heartbeat recovery failed:', error));
    // The eight singleton domain memory writers start once per app process (idempotent) and never gate recovery.
    void import('../app/Providers/MemoryWriterInboxServiceProvider')
      .then(({ memoryWriterInboxProvider }) => memoryWriterInboxProvider.startWriters())
      .catch(error => console.warn('[BackendGraphWS] Memory writers failed to start:', error));
    await recoverPendingAgentCompletions();
    await this.parentLifecycleNotices.recover();
    await this.agentInbox.replayPending();
    void this.recoverPendingChatTurns().catch(error =>
      console.warn('[BackendGraphWS] Pending user turn recovery failed:', error?.name ?? 'unknown error'));
    await this.retryDecisionAnswers();
    type Job = import('../tools/agents/jobRegistry').AgentJob;
    const keyOf = (task: Job['tasks'][number], index: number) => JSON.stringify([index, task.threadId, task.generation ?? 1]);
    const runningKeys = (job: Job) => new Set(job.tasks.flatMap((task, index) =>
      task.status === 'running' && task.threadId && !task.returnedAt ? [keyOf(task, index)] : []));
    // Undefined until the durable job claim succeeds. A claim consumes one restart
    // attempt for the whole job, not one per sibling or decision recheck.
    const pending = new Map<string, Set<string> | undefined>((await agentJobProvider.jobs.jobsForList(1, false))
      .filter(job => job.createdAt <= this.recoveryCutoff && job.status === 'running' && job.visibility !== 'tab')
      .map(job => [job.jobId, undefined]));
    const releaseTaskFromPending = (job: Job, taskIndex: number): void => {
      const task = job.tasks[taskIndex];
      if (!task) return;
      let remaining = pending.get(job.jobId);
      if (!remaining) {
        // The job has not been claimed yet. Retire only this task, preserving
        // every still-running sibling for the outer recovery re-check loop.
        remaining = runningKeys(job);
        pending.set(job.jobId, remaining);
      }
      remaining.delete(keyOf(task, taskIndex));
      if (remaining.size === 0) pending.delete(job.jobId);
    };
    const eligibleTask = async(job: Job, taskIndex: number): Promise<boolean> => {
      const task = job.tasks[taskIndex];
      if (!task || task.status !== 'running' || !task.threadId || task.returnedAt || this.recoveryAbort.signal.aborted) return false;
      const remaining = pending.get(job.jobId);
      const key = keyOf(task, taskIndex);
      if (remaining && !remaining.has(key)) return false;
      const runtime = probeAgentContainerRuntime(undefined, task.threadId, 'desktop');
      if (runtime === true || this.decisionThreadOwned(job.parentChannel ?? 'sulla-desktop', task.threadId)) {
        releaseTaskFromPending(job, taskIndex); // A live owner has taken responsibility for this task.
        return false;
      }
      if (runtime === undefined) return false;
      if (this.deliveringDecisionThreads.has(task.threadId) || await this.hasPendingDecision(task.threadId)) {
        releaseTaskFromPending(job, taskIndex);
        return false;
      }
      return true;
    };
    const eligible = async(job: Job): Promise<boolean> => {
      const exhausted = (job.restartResumeCount ?? 0) >= 2;
      let canResume = false;
      for (let taskIndex = 0; taskIndex < job.tasks.length; taskIndex++) {
        const task = job.tasks[taskIndex];
        if (await eligibleTask(job, taskIndex)) {
          if (!exhausted) return true;
          canResume = true;
        } else if (exhausted && ['queued', 'running', 'parked', 'blocked'].includes(task.status) && !task.returnedAt) {
          // The repository exhausts a whole job. Preserve work owned by a live or parked sibling.
          return false;
        }
      }
      return canResume;
    };
    const recovery = new InterruptedAgentRecoveryService({
      claimInterruptedJobs: max => agentJobProvider.states.claimInterruptedJobs(max, eligible),
      recoveryCandidates:   async() => {
        const candidates = (await agentJobProvider.jobs.jobsForList(1, false))
          .filter(job => pending.has(job.jobId) && job.status === 'running');
        const active = new Set(candidates.map(job => job.jobId));
        for (const id of pending.keys()) if (!active.has(id)) pending.delete(id);
        return candidates;
      },
      claimInterruptedJob: async(id, max) => {
        const remaining = pending.get(id);
        if (remaining) {
          // List rows omit thread/generation. Recheck the full durable row but
          // never charge the job again or adopt a newer task generation.
          const job = await agentJobProvider.jobs.job(id);
          const active = job?.status === 'running' && job.visibility !== 'tab' ? runningKeys(job) : new Set<string>();
          for (const key of remaining) if (!active.has(key)) remaining.delete(key);
          return { resumable: job && remaining.size ? [job] : [], exhausted: [] };
        }
        const claimed = await agentJobProvider.states.claimInterruptedJob(id, max, eligible);
        for (const job of claimed.resumable) pending.set(id, runningKeys(job));
        if (claimed.exhausted.length) pending.delete(id);
        return claimed;
      },
    }, async(job, taskIndex) => {
      // The receipt resolves at dispatch acceptance, not when the long-running worker finishes.
      const receipt = await this.resumeInterruptedTask(job, taskIndex);
      if (receipt === 'deferred') return 'deferred';
      pending.get(job.jobId)?.delete(keyOf(job.tasks[taskIndex], taskIndex));
    }, (job, reason) => {
      if (job.parentChannel && job.parentThreadId) enqueueAgentCompletion(job.parentChannel, job.parentThreadId, { jobId: job.jobId, taskIndex: -1, results: [], failureReason: reason });
    }, 2, undefined, eligibleTask, this.recoveryScheduler);
    await returnedTaskSettlement.settleStranded();
    if ((process as any).type === 'browser') {
      this.orgMessagingAbort?.abort();
      this.orgMessagingAbort = new AbortController();
      this.orgMessengerFleet.run(this.orgMessagingAbort.signal).catch(error => console.warn('[BackendGraphWS] Org messaging stopped unexpectedly:', error));
    }
    let startupResumeStageDrained = false;
    if (pending.size === 0) {
      startupResumeStageDrained = true;
      this.markStartupResumeStageDrained();
    }
    while (pending.size && !this.recoveryAbort.signal.aborted) {
      await waitForAutomaticAgentExecution(this.recoveryAbort.signal);
      try {
        await recovery.recover();
        if (!startupResumeStageDrained) {
          startupResumeStageDrained = true;
          this.markStartupResumeStageDrained();
        }
      } catch (error) {
        if (this.recoveryAbort.signal.aborted) return;
        console.warn('[BackendGraphWS] Retaining pending recovery tasks while services reconnect:', error);
      }
      for (const [id, remaining] of pending) if (remaining?.size === 0) pending.delete(id);
      if (pending.size) await this.waitForRecoveryRecheck();
    }
  }

  private awaitRecoveryDispatchAcceptance(
    key: string,
    dispatch: () => Promise<AgentInboxDeliveryReceipt>,
  ): Promise<AgentInboxDeliveryReceipt | 'handed-off'> {
    const previous = this.activeAborts.get(key);
    return new Promise<AgentInboxDeliveryReceipt | 'handed-off'>((resolve, reject) => {
      let settled = false;
      let watcher: ReturnType<typeof setInterval> | undefined;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: AgentInboxDeliveryReceipt | 'handed-off'): void => {
        if (settled) return;
        settled = true;
        if (watcher) clearInterval(watcher);
        if (timeout) clearTimeout(timeout);
        resolve(value);
      };
      const failed = (error: unknown): void => {
        if (settled) return;
        settled = true;
        if (watcher) clearInterval(watcher);
        if (timeout) clearTimeout(timeout);
        reject(error);
      };
      const resolveWhenAdmitted = (): void => {
        // Known S4 gap: this observes thread-key ownership, not a unique dispatch acceptance token.
        const current = this.activeAborts.get(key);
        if (current && current !== previous) finish('accepted');
      };
      const dispatched = dispatch();
      watcher = setInterval(resolveWhenAdmitted, 100);
      watcher.unref?.();
      timeout = setTimeout(() => finish('handed-off'), RECOVERY_DISPATCH_ACCEPTANCE_TIMEOUT_MS);
      timeout.unref?.();
      void dispatched.then(finish, failed);
      resolveWhenAdmitted();
    });
  }

  private resumeInterruptedTask(job: import('../tools/agents/jobRegistry').AgentJob, taskIndex: number, wakeClaim?: RuntimeWakeRecoveryClaim): Promise<HiddenWorkerResumeResult> {
    const claimedTask = job.tasks[taskIndex];
    if (!claimedTask?.threadId) return Promise.resolve('stale');
    const expected = { threadId: wakeClaim?.threadId ?? claimedTask.threadId, generation: wakeClaim?.generation ?? (claimedTask.generation ?? 1) };
    let receipt: AgentInboxDeliveryReceipt = 'deferred';
    let resolveAccepted!: (result: HiddenWorkerResumeResult) => void;
    let accepted = false;
    const acceptedPromise = new Promise<HiddenWorkerResumeResult>(resolve => { resolveAccepted = resolve });
    const markAccepted = (result: HiddenWorkerResumeResult): void => {
      if (accepted) return;
      accepted = true;
      resolveAccepted(result);
    };
    const dispatcher = new RecoveredAgentTaskDispatcher(agentJobProvider.service, async(current, index, controller) => {
      const task = current.tasks[index], channel = current.parentChannel || 'sulla-desktop';
      if (task.threadId !== expected.threadId || (task.generation ?? 1) !== expected.generation || task.returnedAt || controller.signal.aborted || this.recoveryAbort.signal.aborted) {
        receipt = 'failed';
        markAccepted('stale');
        return;
      }
      const checkin = await this.restartResumeCheckin(current.jobId, index);
      if (this.recoveryAbort.signal.aborted || controller.signal.aborted) { receipt = 'failed'; markAccepted('stale'); return }
      let inputProducerId = task.inputProducerId;
      if (!inputProducerId) {
        inputProducerId = `agent-task:${ current.jobId }:${ index }:${ task.generation ?? 1 }`;
        const updated = await agentJobProvider.states.transition(current.jobId, index, { inputProducerId });
        if (updated?.tasks[index]?.inputProducerId !== inputProducerId) { receipt = 'failed'; markAccepted('stale'); return }
      }
      const dispatchPromise = this.dispatchToAgent(channel, channel === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop',
        agentRestartResumePacket(current, task, index, checkin),
        task.threadId, undefined, task.agentId, 'system', {
          source: 'runtime_restart_recovery', inputProducerId, delegatedJobId: current.jobId, delegatedTaskIndex: index, generation: task.generation ?? 1,
          ...(wakeClaim ? { runtimeWakeRecovery: wakeClaim } : {}),
        }, undefined, controller);
      void this.awaitRecoveryDispatchAcceptance(this.abortKey(channel, expected.threadId), () => dispatchPromise)
        .then(dispatchReceipt => {
          if (dispatchReceipt === 'accepted') markAccepted('accepted');
          else if (dispatchReceipt === 'deferred') markAccepted('deferred');
          else if (dispatchReceipt === 'failed') markAccepted('failed');
          else markAccepted('handed-off');
        })
        .catch(() => markAccepted('deferred'));
      // Keep the durable stop-signal bridge alive for the full worker run even
      // though the scheduler releases its slot as soon as ownership is accepted.
      receipt = await dispatchPromise;
      if (receipt === 'failed') console.warn('[BackendGraphWS] Interrupted worker turn failed; recovery will not replay it in this startup.');
    });
    const run = dispatcher.dispatchIfRunning(job, taskIndex, () => waitForAutomaticAgentExecution(this.recoveryAbort.signal), expected);
    this.dispatchedRuns.add(run);
    void run.then(dispatched => {
      if (!dispatched) markAccepted('stale');
      else if (receipt === 'failed') markAccepted('failed');
      else if (receipt === 'deferred') markAccepted('deferred');
      else markAccepted('accepted');
    }).catch(error => {
      if (error?.name === 'AbortError' || this.recoveryAbort.signal.aborted) { markAccepted('stale'); return }
      console.error('[BackendGraphWS] Interrupted worker dispatch failed:', error);
      markAccepted('deferred');
    }).finally(() => this.dispatchedRuns.delete(run));
    return acceptedPromise;
  }

  private async restartResumeCheckin(jobId: string, taskIndex: number): Promise<import('../database/models/AgentJobMessagingModel').AgentJobCheckin | null> {
    try {
      return (await agentJobProvider.messaging.telemetryForJob(jobId))[taskIndex]?.latestCheckin ?? null;
    } catch (error) {
      console.warn('[BackendGraphWS] Resume check-in unavailable; continuing with durable workspace:', error);
      return null;
    }
  }

  private waitForRecoveryRecheck(): Promise<void> {
    return new Promise((resolve, reject) => {
      const signal = this.recoveryAbort.signal;
      const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(Object.assign(new Error('Recovery stopped'), { name: 'AbortError' })) };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, 30_000);
      timer.unref?.();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  private async hasPendingDecision(threadId: string): Promise<boolean> {
    const { PendingDecisionRepository } = await import('../repositories/PendingDecisionRepository');
    return new PendingDecisionRepository(postgresClient).hasPendingForConversation(threadId);
  }

  /**
   * Dynamically subscribe to a custom agent channel so it can receive messages.
   * Messages on custom agent channels are treated as 'sulla-desktop' trigger type.
   */
  subscribeToChannel(channelId: string): void {
    if (this.subscribedChannels.has(channelId)) return;
    this.wsService.connect(channelId);
    const unsub = this.wsService.onMessage(channelId, (msg) => {
      this.handleChannelMessageSafely(channelId, 'sulla-desktop', msg);
    });
    if (unsub) this.unsubscribes.push(unsub);
    this.subscribedChannels.add(channelId);
  }

  /** Subscribe to every enabled DB-backed agent channel. */
  private async subscribeToAgentChannels(): Promise<void> {
    try {
      const { agentDefinitionService } = await import('./AgentDefinitionService');
      for (const agent of await agentDefinitionService.list()) {
        if (agent.enabled && agent.status !== 'archive') this.subscribeToChannel(agent.slug);
      }
    } catch (err) {
      console.error('[BackendGraphWS] Error scanning agent channels:', err);
    }
  }

  // ------------------------------------------------------------------
  // Unified channel message handling — dispatches to default agent via GraphRegistry
  // ------------------------------------------------------------------

  /**
   * A turn can fail before dispatchToAgent's own error handling starts (for
   * example a database read while resolving the route). Without this the
   * rejection went nowhere: the window never heard the turn ended and showed
   * "working" forever. Report it on the thread and end the run state.
   */
  private async handleChannelMessageSafely(
    channelId: string,
    triggerType: 'sulla-desktop' | 'heartbeat',
    msg: WebSocketMessage,
  ): Promise<void> {
    try {
      await this.handleChannelMessage(channelId, triggerType, msg);
    } catch (err: any) {
      if (err?.name === 'AbortError' || agentExecutionReadiness.draining) return;
      console.error(`[BackendGraphWS] ${ msg.type } on ${ channelId } failed before the agent started:`, err);
      if (msg.type !== 'user_message' && msg.type !== 'inject_message') return;
      const data = typeof msg.data === 'string' ? {} : (msg.data as any);
      const threadId = typeof data?.threadId === 'string' ? data.threadId : undefined;
      const rawSend = data?.humanSend as Partial<HumanSendDispatch> | undefined;
      const send = typeof rawSend?.sendId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(rawSend.sendId) && threadId
        ? {
          sendId: rawSend.sendId,
          ...(Array.isArray(rawSend.coalescedSendIds) ? { coalescedSendIds: rawSend.coalescedSendIds.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)).slice(0, 100) } : {}),
          route: rawSend.route === 'steer' || rawSend.route === 'new_turn' ? rawSend.route : 'idle',
          path: rawSend.path === 'queued' || rawSend.path === 'injected' ? rawSend.path : 'sent_fresh',
          enqueuedAtMs: typeof rawSend.enqueuedAtMs === 'number' && Number.isFinite(rawSend.enqueuedAtMs) ? rawSend.enqueuedAtMs : Date.now(),
        } satisfies HumanSendDispatch
        : undefined;
      if (send && threadId) this.rejectHumanSend(channelId, threadId, send);
      this.emitMessage(channelId, 'assistant_message', {
        content:   `Agent error: ${ err?.message || String(err) }`,
        role:      'assistant',
        kind:      'error',
        thread_id: threadId,
      });
      this.emitMessage(channelId, 'transfer_data', {
        role: 'system', content: 'graph_execution_complete', stopReason: 'error', waitingForUser: false, thread_id: threadId,
      });
    }
  }

  private recordBackendStopSnapshot(threadId: string, fallbackRunId?: string): void {
    const state = GraphRegistry.get(threadId)?.state as any;
    const metadata = state?.metadata;
    const logThreadId = typeof metadata?.conversationId === 'string' ? metadata.conversationId
      : typeof metadata?.threadId === 'string' ? metadata.threadId : threadId;
    const runId = typeof metadata?.runId === 'string' ? metadata.runId : fallbackRunId;
    const clientRunId = metadata?.isSubAgent === true ? undefined
      : typeof metadata?.clientRunId === 'string' ? metadata.clientRunId : undefined;
    const now = Date.now();
    const lastActivityAt = typeof metadata?.lastActivityMs === 'number' && Number.isFinite(metadata.lastActivityMs) && metadata.lastActivityMs > 0
      ? metadata.lastActivityMs : undefined;
    const snapshot = Object.freeze({
      threadId: logThreadId,
      ...(runId ? { runId } : {}),
      ...(clientRunId ? { clientRunId } : {}),
      phase: 'stop_snapshot', source: 'backend_stop', activitySource: 'unknown',
      status: 'stopped', at: now,
      ...(lastActivityAt ? { lastActivityAt, quietMs: Math.max(0, now - lastActivityAt) } : {}),
    });
    try {
      const { getConversationLogger } = require('./ConversationLogger');
      getConversationLogger().recordChatStallTrace(snapshot, runId);
    } catch { /* Stop must not wait on or fail because of diagnostics. */ }
  }

  private async handleChannelMessage(
    channelId: string,
    _triggerType: 'sulla-desktop' | 'heartbeat',
    msg: WebSocketMessage,
  ): Promise<void> {
    const candidateThread = (msg.data as { threadId?: unknown } | null)?.threadId;
    if (channelId !== MOBILE_RELAY_CHANNEL_ID && typeof candidateThread === 'string' && candidateThread.startsWith('remote_')
        && ['user_message', 'inject_message', 'stop_run'].includes(msg.type)) return;
    if ((msg.type === 'user_message' || msg.type === 'inject_message') && msg.data && typeof msg.data === 'object') {
      const data = msg.data as any;
      msg = { ...msg, data: { ...data, metadata: DecisionAnswerDelivery.publicMetadata(data.metadata) } };
    }
    if (msg.type === 'stop_run') {
      const data = typeof msg.data === 'string' ? {} : (msg.data as any);
      const stopThreadId = typeof data?.threadId === 'string' ? data.threadId.trim() : '';
      const stopTabId = typeof data?.tabId === 'string' ? data.tabId.trim() : '';
      console.log(`[BackendGraphWS:stop_run] channelId=${ channelId }, tabId=${ stopTabId || '(none)' }, threadId=${ stopThreadId || '(none)' }`);

      // A WebSocket channel is shared by every desktop chat tab. It is not a
      // run-ownership boundary, so missing/stale client identity must fail
      // closed. A stale thread id simply finds no active abort handle.
      if (!stopThreadId) {
        console.warn(`[BackendGraphWS:stop_run] ignored unscoped stop for channelId=${ channelId }, tabId=${ stopTabId || '(none)' }`);
        return;
      }
      const stopKey = this.abortKey(channelId, stopThreadId);
      const relayRun = channelId === MOBILE_RELAY_CHANNEL_ID ? this.relayRuns.get(stopThreadId) : undefined;
      if (channelId === MOBILE_RELAY_CHANNEL_ID && (!relayRun || relayRun.id !== data?.relayRunId)) return;
      // Capture scoped run/activity before stop handlers and abort mutate state.
      this.recordBackendStopSnapshot(stopThreadId, relayRun?.id);
      const stoppedPendingTurnIds = this.pendingChatTurnIdsForStop(channelId, stopThreadId);
      for (const messageId of stoppedPendingTurnIds) {
        if (!messageId.startsWith('user_')) continue;
        const sendKey = this.humanSendKey(channelId, stopThreadId, messageId.slice('user_'.length));
        this.cancelledHumanSends.add(sendKey);
        this.failedBeforeAppendHumanSends.delete(sendKey);
      }
      if (this.cancelledHumanSends.size > 2048) {
        const oldest = this.cancelledHumanSends.values().next().value as string | undefined;
        if (oldest) this.cancelledHumanSends.delete(oldest);
      }
      this.suspendedRuns?.delete(stopKey);
      this.pendingSleepResumes?.delete(stopKey);
      this.activeAborts.get(stopKey)?.stop();
      relayRun?.controller.abort();
      for (const wait of this.readinessWaits?.get(stopKey) ?? []) wait.abort();
      if (this.pendingChatTurnRepository && stoppedPendingTurnIds.length) {
        await this.pendingChatTurnRepository.cancel(channelId, stopThreadId, stoppedPendingTurnIds)
          .catch(async error => {
            console.warn(`[BackendGraphWS] Could not clear pending user turn markers for stopped thread ${ stopThreadId }:`, error?.name ?? 'unknown error');
            await this.releasePendingChatTurnsStillOwned(channelId, stopThreadId, stoppedPendingTurnIds);
            this.schedulePendingChatTurnRecoveryRetry();
          });
      }
      setCompletionInboxStopped(channelId, stopThreadId, true);
      return;
    }

    if (msg.type === 'decision_answer_queued') {
      const { decisionService } = await import('./DecisionService');
      const record = await decisionService.find((msg.data as any)?.decisionId);
      if (record?.channel === channelId && record.kind === 'question' && record.answerDelivery === 'queued') {
        this.retryDecisionAnswers();
      }
      return;
    }

    if (msg.type === 'agent_inbox_message') {
      const data = typeof msg.data === 'string' ? {} : (msg.data as any);
      const envelope = data?.envelope;
      if (!envelope?.ids?.messageId || !envelope?.body || envelope?.kind !== 'peer') return;
      let target: AgentInboxTarget;
      try {
        target = await this.inboxReceiverResolver.resolve(channelId, envelope.targetId, envelope.replyToThreadId ?? data?.targetThreadId);
      } catch (error) {
        if (error instanceof AmbiguousAgentInboxTargetError || error instanceof NoAgentInboxTargetError) {
          const senderChannel = String(envelope.senderChannel || '');
          const senderThreadId = String(envelope.senderThreadId || '');
          if (senderChannel && senderThreadId) {
            this.emitMessage(senderChannel, 'subconscious_message', {
              content: `a2a delivery ${ envelope.ids.messageId } failed`, role: 'assistant', kind: 'a2a_delivery_status', thread_id: senderThreadId,
              a2aDeliveryStatus: { messageId: envelope.ids.messageId, status: 'failed', reason: error.message },
            });
            await this.agentInbox.receive({
              envelope: { from: channelId, kind: 'blocker', body: `Peer message was not delivered: ${error.message} Re-address the message using <channel:${channelId}#threadId-or-jobId>... if needed.`, senderChannel: channelId, ids: { messageId: nextMessageId() } },
              target: { channel: senderChannel, threadId: senderThreadId, agentId: senderChannel },
            });
          } else console.warn('[BackendGraphWS] peer routing error could not wake sender: sender thread/channel missing', { senderChannel, senderThreadId });
          return;
        }
        throw error;
      }
      let receipt: Awaited<ReturnType<AgentInbox['receive']>> | AgentInboxDeliveryReceipt;
      try {
        receipt = await this.agentInbox.receive({ envelope, target });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const senderChannel = String(envelope.senderChannel || '');
        const senderThreadId = String(envelope.senderThreadId || '');
        if (senderChannel && senderThreadId) {
          this.emitMessage(senderChannel, 'subconscious_message', {
            content: `a2a delivery ${envelope.ids.messageId} failed`, role: 'assistant', kind: 'a2a_delivery_status', thread_id: senderThreadId,
            a2aDeliveryStatus: { messageId: envelope.ids.messageId, status: 'failed', reason },
          });
          await this.agentInbox.receive({
            envelope: { from: channelId, kind: 'blocker', body: `Peer message was not delivered: ${reason} Re-address the message using <channel:${channelId}#threadId-or-jobId>... if needed.`, senderChannel: channelId, ids: { messageId: nextMessageId() } },
            target: { channel: senderChannel, threadId: senderThreadId, agentId: senderChannel },
          });
        }
        return;
      }
      this.emitMessage(channelId, 'subconscious_message', {
        content: envelope.body, role: 'assistant', kind: 'channel_message',
        // The sender's structured blocker/contract intent is authoritative.
        agentReporting: envelope.kind === 'blocker' || envelope.kind === 'contract' ? 'brief' : undefined,
        thread_id: target.threadId,
        senderId: envelope.from,
        senderChannel: envelope.senderChannel,
        senderLabel: envelope.senderLabel,
        senderJobId: envelope.senderJobId,
        fromThreadId: envelope.senderThreadId,
        targetId: envelope.targetId,
      });
      if (envelope.senderChannel && envelope.senderThreadId) {
        const delivery = mapInboxReceiptToA2aStatus(receipt);
        this.emitMessage(envelope.senderChannel, 'subconscious_message', {
          content: `a2a delivery ${ envelope.ids.messageId } ${ delivery.status }${ delivery.reason ? ` (${delivery.reason})` : '' }`, role: 'assistant', kind: 'a2a_delivery_status', thread_id: envelope.senderThreadId,
          a2aDeliveryStatus: { messageId: envelope.ids.messageId, ...delivery },
        });
        if (delivery.status === 'failed') await this.agentInbox.receive({
          envelope: { from: channelId, kind: 'blocker', body: `Peer message was not delivered: ${delivery.reason || 'delivery failed'}. Re-address the message using <channel:${channelId}#threadId-or-jobId>... if needed.`, senderChannel: channelId, ids: { messageId: nextMessageId() } },
          target: { channel: envelope.senderChannel, threadId: envelope.senderThreadId, agentId: envelope.senderChannel },
        });
      }
      return;
    }

    if (msg.type === 'new_conversation') {
      const data = typeof msg.data === 'string' ? {} : (msg.data as any);
      const threadId = data?.threadId as string | undefined;
      if (threadId) {
        GraphRegistry.delete(threadId);
        const key = threadId;
        const container = this.conversationContainers.get(key);
        if (container) {
          clearTimeout(container.idleTimer);
          this.conversationContainers.delete(key);
          await container.lifecycle.close('new-conversation', 'BackendGraphWebSocketService.handleChannelMessage')
            .catch(error => console.warn('[BackendGraphWS] Failed to close conversation container:', error));
        }
      }
      return;
    }

    // Human send receipt/cancellation protocol is scoped to one channel/thread.
    // Dedupe state is keyed by opaque ids only; message content never enters the ledger or perf log.
    const humanData = typeof msg.data === 'string' ? {} : (msg.data as any);
    const humanThreadId = typeof humanData?.threadId === 'string' ? humanData.threadId : undefined;
    const rawHumanSend = humanData?.humanSend as Partial<HumanSendDispatch> | undefined;
    const sendId = typeof rawHumanSend?.sendId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(rawHumanSend.sendId)
      ? rawHumanSend.sendId
      : undefined;
    const enqueuedAtMs = typeof rawHumanSend?.enqueuedAtMs === 'number' && Number.isFinite(rawHumanSend.enqueuedAtMs)
      ? rawHumanSend.enqueuedAtMs
      : Date.now();
    const send: HumanSendDispatch | undefined = sendId ? {
      sendId,
      ...(Array.isArray(rawHumanSend?.coalescedSendIds) ? { coalescedSendIds: rawHumanSend.coalescedSendIds.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)).slice(0, 100) } : {}),
      route: rawHumanSend?.route === 'steer' || rawHumanSend?.route === 'new_turn' ? rawHumanSend.route : 'idle',
      path: rawHumanSend?.path === 'queued' || rawHumanSend?.path === 'injected' ? rawHumanSend.path : 'sent_fresh',
      enqueuedAtMs,
    } : undefined;

    const suppliedContent = typeof humanData?.content === 'string' ? humanData.content.trim() : '';
    const suppliedAttachments = Array.isArray(humanData?.metadata?.attachments) && humanData.metadata.attachments.length > 0;
    const suppliedFiles = Array.isArray(humanData?.metadata?.fileReferences) && humanData.metadata.fileReferences.length > 0;
    if (msg.type !== 'cancel_human_send' && send && humanThreadId && !suppliedContent && !suppliedAttachments && !suppliedFiles) {
      this.rejectHumanSend(channelId, humanThreadId, send);
      return;
    }

    if (msg.type === 'cancel_human_send') {
      const threadId = humanThreadId;
      const sendIds = [...new Set([
        ...(Array.isArray(humanData?.sendIds) ? humanData.sendIds : []),
        ...(send ? this.humanSendIds(send) : []),
      ])];
      if (!threadId) return;
      const cancelledIds = new Set<string>();
      for (const rawId of sendIds) {
        if (typeof rawId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(rawId)) continue;
        const key = this.humanSendKey(channelId, threadId, rawId);
        const accepted = this.humanSendReceipts.get(key);
        if (accepted) {
          // A cancellation can race the accepted receipt. Keep the already
          // accepted transcript entry; cancelling it here would lie to the UI.
          this.emitHumanSendReceipt(channelId, {
            sendId: rawId, route: accepted.route, path: accepted.path, enqueuedAtMs,
          }, threadId, 'accepted', accepted.deliveredLive);
          continue;
        }
        this.humanSendReceipts.delete(key);
        this.cancelledHumanSends.add(key);
        this.failedBeforeAppendHumanSends.delete(key);
        this.humanSendInFlight.delete(key);
        cancelledIds.add(`user_${ rawId }`);
        if (this.cancelledHumanSends.size > 2048) {
          const oldest = this.cancelledHumanSends.values().next().value as string | undefined;
          if (oldest) this.cancelledHumanSends.delete(oldest);
        }
        this.emitHumanSendReceipt(channelId, {
          sendId: rawId,
          route: accepted?.route ?? (rawHumanSend?.route === 'new_turn' ? 'new_turn' : 'steer'),
          path: accepted?.path ?? (rawHumanSend?.path === 'queued' ? 'queued' : 'injected'),
          enqueuedAtMs,
        }, threadId, 'cancelled');
      }
      const pendingChatTurnRepository = this.pendingChatTurnRepository;
      if (pendingChatTurnRepository && cancelledIds.size) {
        await pendingChatTurnRepository.cancel(channelId, threadId, [...cancelledIds])
          .catch(async error => {
            console.warn(`[BackendGraphWS] Could not persist cancelled human sends for thread ${ threadId }:`, error?.name ?? 'unknown error');
            await this.releasePendingChatTurnsStillOwned(channelId, threadId, [...cancelledIds]);
          });
      }
      return;
    }

    const sendKey = sendId && humanThreadId ? this.humanSendKey(channelId, humanThreadId, sendId) : undefined;
    if (send && sendKey) {
      const existingReceipt = this.humanSendReceipts.get(sendKey);
      if (existingReceipt) {
        this.emitHumanSendReceipt(channelId, { ...send, route: existingReceipt.route, path: existingReceipt.path }, humanThreadId!, 'accepted', existingReceipt.deliveredLive);
        return;
      }
      if (this.cancelledHumanSends.has(sendKey)) {
        const failedNewTurnRetry = send.route === 'new_turn' && this.failedBeforeAppendHumanSends.has(sendKey);
        if (failedNewTurnRetry) this.cancelledHumanSends.delete(sendKey);
        else {
          this.emitHumanSendReceipt(channelId, send, humanThreadId!, 'cancelled');
          return;
        }
      }
      if (this.humanSendInFlight.has(sendKey)) return;
      this.humanSendInFlight.add(sendKey);
    }
    const releaseInFlightSend = (reject: boolean) => {
      if (reject && send && humanThreadId) {
        this.rejectHumanSend(channelId, humanThreadId, send);
        return;
      }
      if (send && humanThreadId) {
        for (const id of this.humanSendIds(send)) this.humanSendInFlight.delete(this.humanSendKey(channelId, humanThreadId, id));
      } else if (sendKey) {
        this.humanSendInFlight.delete(sendKey);
      }
    };
    // Stamped before the steer/fresh-dispatch split: both paths order the default-chat write by it.
    const humanTurnAcceptedSeq = this.humanTurnSequence?.next() ?? Date.now();

    // ── Inject message into running graph state (no execution trigger) ──
    const incomingMetadata = humanData?.metadata as Record<string, unknown> | undefined;
    const routeChanging = !!(incomingMetadata?.agentId || incomingMetadata?.workflowId || incomingMetadata?.useCaseIntent
      || incomingMetadata?.inputSource === 'voice' || (Array.isArray(incomingMetadata?.attachments) && incomingMetadata.attachments.length > 0));
    const shouldSteerUserMessage = msg.type === 'user_message' && !!send && !routeChanging;
    const routeThreadId = humanThreadId ?? (typeof humanData?.threadId === 'string' ? humanData.threadId : undefined);
    const routeRun = routeThreadId ? this.activeAborts.get(this.abortKey(channelId, routeThreadId)) : undefined;
    const routeGraph = routeThreadId ? GraphRegistry.get(routeThreadId) : undefined;
    const routeGraphBusy = !!routeGraph && (
      agentJobLifecycle.hasLiveWaiter(routeThreadId!)
      || (routeGraph.state.metadata as any)?.delegatedRunActive === true
    );
    if (send && routeChanging && routeThreadId && ((routeRun && !routeRun.signal.aborted) || routeGraphBusy)) {
      // Do not replace a live turn when renderer state lagged behind the
      // backend. Tell the renderer to keep the original send visibly queued;
      // it can retry with the same id after the active turn ends.
      this.rejectHumanSend(channelId, routeThreadId, { ...send, route: 'new_turn', path: 'queued' });
      return;
    }
    if (send && humanThreadId && channelId === SULLA_DESKTOP_CHANNEL_ID
        && !await this.recoverPendingChatTurnsBeforeLiveSend(channelId, humanThreadId)) {
      // Keep the new send durably queued behind the older marker rather than
      // allowing a fresh run to overtake it while recovery is retrying.
      const deferredSend: HumanSendDispatch = {
        ...send,
        route: this.activeAborts.has(this.abortKey(channelId, humanThreadId)) ? 'new_turn' : 'idle',
        path: 'sent_fresh',
      };
      const pendingUserTurnId = await this.claimPendingHumanTurn({
        channelId,
        triggerType: _triggerType,
        threadId: humanThreadId,
        message: suppliedContent,
        scopedWorkflowId: humanData?.metadata?.workflowId,
        overrideAgentId: humanData?.metadata?.agentId,
        inputSource: humanData?.metadata?.inputSource,
        metadata: humanData?.metadata,
        send: deferredSend,
        acceptedSeq: humanTurnAcceptedSeq,
      });
      if (pendingUserTurnId !== undefined) {
        this.acceptHumanSend(channelId, humanThreadId, deferredSend, false);
        if (pendingUserTurnId) {
          await this.releasePendingChatTurnsStillOwned(channelId, humanThreadId, [pendingUserTurnId]);
        }
        return;
      }
      // Persistence failed open; continue with ordinary live dispatch. It is
      // still preferable to an unbounded database wait that strands the send.
    }
    let preclaimedSteerTurn: { sendId: string; pendingUserTurnId: string | null | undefined } | undefined;
    if (msg.type === 'inject_message' || shouldSteerUserMessage) {
      const data = typeof msg.data === 'string' ? { content: msg.data } : (msg.data as any);
      const content = (data?.content ?? '').trim();
      const threadId = data?.threadId as string | undefined;
      const hasAttachments = (Array.isArray(data?.metadata?.attachments) && data.metadata.attachments.length > 0)
        || (Array.isArray(data?.metadata?.fileReferences) && data.metadata.fileReferences.length > 0);
      if ((!content && !hasAttachments) || !threadId) {
        releaseInFlightSend(true);
        return;
      }
      if (channelId === MOBILE_RELAY_CHANNEL_ID) {
        const run = this.relayRuns.get(threadId);
        if (!run || run.id !== data?.relayRunId || run.controller.signal.aborted) {
          releaseInFlightSend(true);
          return;
        }
      }

      // Only a thread with a run in flight can absorb a steer. A registered
      // but idle graph would just hold the message with nobody to read it.
      const runKey = this.abortKey(channelId, threadId);
      const activeRun = this.activeAborts.get(runKey);
      const existing = activeRun && !activeRun.signal.aborted ? GraphRegistry.get(threadId) : undefined;
      if (existing) {
        if (existing.state.metadata.supportSessionId !== data?.metadata?.supportSessionId && data?.metadata?.supportSessionId) {
          try {
            await this.applySupportSessionCapability(existing.state, data?.metadata);
          } catch (error) {
            releaseInFlightSend(true);
            throw error;
          }
        }
        if (send && humanThreadId && this.cancelledHumanSend(channelId, humanThreadId, send)) return;
        // The run can finish while support capabilities are loaded. Only append
        // to the state still owned by the same live run; otherwise fall through
        // to a fresh dispatch so no final-iteration steer is orphaned.
        const sameLiveRun = activeRun !== undefined && this.activeAborts.get(runKey) === activeRun
          && !activeRun.signal.aborted
          && GraphRegistry.get(threadId)?.state === existing.state;
        if (!sameLiveRun) {
          console.info(`[BackendGraphWS] Run changed while accepting a human send for thread ${ threadId }; handing it to a fresh turn`);
        } else {
          // Run in flight — steer it without starting a new execution.
          const attachments = data?.metadata?.attachments as any[] | undefined;
          const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
          const files = Array.isArray(data?.metadata?.fileReferences) ? data.metadata.fileReferences : [];
          const fileContext = files.length ? `\n\n<attached_files>\n${ files.map((file:any) => `- ${ file.name ?? file.path } · file ${ file.fileId } · version ${ file.versionId } · path ${ file.path }`).join('\n') }\nWhen returning one of these files, include a sulla-file:// link with fileId, version, path, and name query parameters so Desktop renders a durable file card.\n</attached_files>` : '';
          const contextualContent = `${ content }${ fileContext }`;
          const messageContent: any = hasAttachments
            ? [{ type: 'text', text: contextualContent }, ...attachments.filter((a: any) => a?.type === 'image' && a?.source?.type === 'base64')]
            : contextualContent;

          const steerSend: HumanSendDispatch | undefined = send ? { ...send, route: 'steer', path: 'injected' } : undefined;
          const pendingUserTurnId = steerSend ? await this.claimPendingHumanTurn({
            channelId,
            triggerType: _triggerType,
            threadId,
            message: content,
            scopedWorkflowId: data?.metadata?.workflowId,
            overrideAgentId: data?.metadata?.agentId,
            inputSource: data?.metadata?.inputSource,
            metadata: data?.metadata,
            send: steerSend,
            acceptedSeq: humanTurnAcceptedSeq,
          }) : undefined;
          const sameLiveRunAfterClaim = activeRun !== undefined && this.activeAborts.get(runKey) === activeRun
            && !activeRun.signal.aborted
            && GraphRegistry.get(threadId)?.state === existing.state;
          if (!sameLiveRunAfterClaim) {
            if (steerSend) preclaimedSteerTurn = { sendId: steerSend.sendId, pendingUserTurnId };
            console.info(`[BackendGraphWS] Run changed while persisting a steer for thread ${ threadId }; handing it to a fresh turn`);
          } else {
            if (pendingUserTurnId === null && steerSend) {
              this.acceptHumanSend(channelId, threadId, steerSend, false);
              return;
            }
            const stablePendingUserTurnId = pendingUserTurnId === undefined && steerSend
              ? `user_${ steerSend.sendId }`
              : pendingUserTurnId;
            const takenLive = injectSteer(existing.state, {
              id:        send ? `user_${ send.sendId }` : nextMessageId(),
              role:      'user',
              content:   messageContent,
              timestamp: Date.now(),
              metadata:  {
                ...data?.metadata,
                ...(send ? { humanSendId: send.sendId, humanSendIds: this.humanSendIds(send), humanSendEnqueuedAtMs: send.enqueuedAtMs } : {}),
                ...(stablePendingUserTurnId ? { pendingUserTurnId: stablePendingUserTurnId } : {}),
                source: data?.metadata?.source || 'inject',
                inputSource: data?.metadata?.inputSource || 'keyboard',
              },
            } as any, steerSend ? { onDelivered: () => this.markHumanSendDeliveredLive(channelId, threadId, steerSend) } : {});
            if (steerSend) {
              if (activeRun && stablePendingUserTurnId) this.addPendingChatTurnToRun(activeRun, runKey, stablePendingUserTurnId);
              this.acceptHumanSend(channelId, threadId, steerSend, takenLive);
              // A steer into an already-running Sulla chat makes it the chat the human is using now.
              this.observeDefaultSullaChat({
                channelId, threadId, agentId: String((existing.state.metadata as any)?.agentId || existing.state.metadata.wsChannel || ''),
                humanSend: true, acceptedSeq: humanTurnAcceptedSeq,
              });
            }
            console.log(`[BackendGraphWS] Steered running thread ${ threadId }`);
            return;
          }
        }
      }

      if (channelId === MOBILE_RELAY_CHANNEL_ID) {
        releaseInFlightSend(true);
        return;
      }

      // Graph not found — fall through to full dispatch (triggers execution)
      console.log(`[BackendGraphWS] inject_message: no running state for thread ${ threadId }, falling back to full dispatch`);
    }

    if (msg.type !== 'user_message' && msg.type !== 'inject_message') {
      releaseInFlightSend(true);
      return;
    }

    const data = typeof msg.data === 'string' ? { content: msg.data } : (msg.data as any);
    const content = (data?.content ?? '').trim();
    const hasAttachments = (Array.isArray(data?.metadata?.attachments) && data.metadata.attachments.length > 0)
      || (Array.isArray(data?.metadata?.fileReferences) && data.metadata.fileReferences.length > 0);
    if (!content && !hasAttachments) {
      releaseInFlightSend(true);
      return;
    }

    // A hidden sub-agent opened in a tab is still driven by its spawn_agent
    // runner. A message typed into that tab steers the live run; starting a
    // second execution on the same state would race the runner.
    const delegated = typeof data?.threadId === 'string' ? GraphRegistry.get(data.threadId) : undefined;
    // A sub-agent parked mid in-process wait for its own children owns that
    // turn's lifecycle the same way: inject and release its waiter instead of
    // falling through to a disconnected new dispatchToAgent turn below.
    const parkedWaiter = typeof data?.threadId === 'string' && BackendGraphWebSocketService.runnerIdleOwner(data.threadId, delegated?.state);
    if ((content || hasAttachments) && delegated && (parkedWaiter || BackendGraphWebSocketService.runnerOwnsThread(data.threadId as string, delegated.state))) {
      const delegatedState = delegated.state;
      const hasLiveWaiter = parkedWaiter;
      if (delegatedState.metadata.supportSessionId !== data?.metadata?.supportSessionId && data?.metadata?.supportSessionId) {
        try {
          await this.applySupportSessionCapability(delegatedState, data?.metadata);
        } catch (error) {
          releaseInFlightSend(true);
          throw error;
        }
      }
      if (send && humanThreadId && this.cancelledHumanSend(channelId, humanThreadId, send)) return;
      const stillDelegated = GraphRegistry.get(data.threadId as string)?.state === delegatedState
        && (hasLiveWaiter || BackendGraphWebSocketService.runnerOwnsThread(data.threadId as string, delegatedState));
      if (stillDelegated) {
        const delegatedThreadId = data.threadId as string;
        const steerSend: HumanSendDispatch | undefined = send ? { ...send, route: 'steer', path: 'injected' } : undefined;
        const takenLive = injectSteer(delegatedState, {
          id:        send ? `user_${ send.sendId }` : nextMessageId(),
          role:      'user',
          content,
          timestamp: Date.now(),
          metadata:  {
            ...data?.metadata,
            ...(send ? { humanSendId: send.sendId, humanSendIds: this.humanSendIds(send), humanSendEnqueuedAtMs: send.enqueuedAtMs } : {}),
            source: data?.metadata?.source || 'inject',
            inputSource: data?.metadata?.inputSource || 'keyboard',
          },
        } as any, steerSend ? { onDelivered: () => this.markHumanSendDeliveredLive(channelId, delegatedThreadId, steerSend) } : {});
        if (steerSend) this.acceptHumanSend(channelId, delegatedThreadId, steerSend, takenLive);
        if (parkedWaiter) agentJobLifecycle.wake(delegatedThreadId);
        console.log(`[BackendGraphWS] Steered delegated run ${ delegatedThreadId }`);
        return;
      }
    }

    // ThreadId is owned by the frontend chat interface — reuse it to maintain conversation
    const threadIdFromMsg = data?.threadId as string | undefined;

    // Scheduler ack
    const metadata = data?.metadata;
    if (metadata?.origin === 'scheduler' && typeof metadata?.eventId === 'number') {
      this.wsService.send(channelId, {
        type:      'scheduler_ack',
        data:      { eventId: metadata.eventId },
        timestamp: Date.now(),
      });
    }

    // Extract optional overrides from message metadata
    const scopedWorkflowId = metadata?.workflowId as string | undefined;
    const overrideAgentId = metadata?.agentId as string | undefined;
    const inputSource = metadata?.inputSource as string | undefined;

    if (channelId === MOBILE_RELAY_CHANNEL_ID) {
      if (msg.type !== 'user_message' || !threadIdFromMsg || typeof data?.relayRunId !== 'string'
          || this.relayRuns.has(threadIdFromMsg)) {
        releaseInFlightSend(true);
        return;
      }
      const run = { id: data.relayRunId as string, controller: new AbortController() };
      this.relayRuns.set(threadIdFromMsg, run);
      inboundWakeHold.hold(this.abortKey(channelId, threadIdFromMsg), 'inbound mobile relay message');
      let status: string = 'failed';
      try {
        status = await this.dispatchToAgent(channelId, _triggerType, content, threadIdFromMsg, scopedWorkflowId,
          overrideAgentId, inputSource, metadata, undefined, run.controller);
      } finally {
        releaseInFlightSend(false);
        this.relayRuns.delete(threadIdFromMsg);
        inboundWakeHold.release(this.abortKey(channelId, threadIdFromMsg));
        this.emitMessage(channelId, 'relay_dispatch_complete', {
          thread_id: threadIdFromMsg, relayRunId: run.id,
          outcome: run.controller.signal.aborted ? 'stopped' : status,
        });
      }
      return;
    }

    const failedNewTurnRetry = !!send && !!humanThreadId && send.route === 'new_turn'
      && this.failedBeforeAppendHumanSends.has(this.humanSendKey(channelId, humanThreadId, send.sendId));
    const route: HumanSendRoute = failedNewTurnRetry
      || (threadIdFromMsg && this.activeAborts.has(this.abortKey(channelId, threadIdFromMsg))) ? 'new_turn' : 'idle';
    const acceptedSend: HumanSendDispatch | undefined = send ? {
      ...send,
      route,
      path: 'sent_fresh',
    } : undefined;
    const pendingUserTurnId = acceptedSend && preclaimedSteerTurn?.sendId === acceptedSend.sendId
      ? preclaimedSteerTurn.pendingUserTurnId
      : acceptedSend ? await this.claimPendingHumanTurn({
      channelId,
      triggerType: _triggerType,
      threadId: threadIdFromMsg ?? '',
      message: content,
      scopedWorkflowId,
      overrideAgentId,
      inputSource,
      metadata,
      send: acceptedSend,
      acceptedSeq: humanTurnAcceptedSeq,
      workerMappingNewHumanTurn: isWorkerMappingHumanTurn(msg.type, channelId, metadata),
    }) : undefined;
    if (pendingUserTurnId === null && acceptedSend && threadIdFromMsg) {
      this.acceptHumanSend(channelId, threadIdFromMsg, acceptedSend, false);
      return;
    }
    const stablePendingUserTurnId = pendingUserTurnId === undefined && acceptedSend
      ? `user_${ acceptedSend.sendId }`
      : pendingUserTurnId;
    if (pendingUserTurnId === undefined && stablePendingUserTurnId && threadIdFromMsg) {
      this.trackPendingChatTurnId(
        this.pendingChatTurnIdsAwaitingDispatch,
        this.abortKey(channelId, threadIdFromMsg),
        stablePendingUserTurnId,
      );
    }
    const dispatchMetadata = {
      ...metadata,
      workerMappingNewHumanTurn: isWorkerMappingHumanTurn(msg.type, channelId, metadata),
      ...(acceptedSend ? { humanSend: acceptedSend } : {}),
      ...(stablePendingUserTurnId ? { pendingUserTurnId: stablePendingUserTurnId } : {}),
      humanTurnAcceptedSeq,
    };
    const dispatch = this.dispatchToAgent(channelId, _triggerType, content, threadIdFromMsg, scopedWorkflowId, overrideAgentId, inputSource, dispatchMetadata);
    if (acceptedSend && threadIdFromMsg) {
      void dispatch.then(async status => {
        if (status === 'accepted') return;
        if (agentExecutionReadiness.draining) return;
        if (pendingUserTurnId) await this.releasePendingChatTurnsStillOwned(channelId, threadIdFromMsg, [pendingUserTurnId]);
        this.rejectHumanSend(channelId, threadIdFromMsg, acceptedSend);
      }).catch(async() => {
        if (agentExecutionReadiness.draining) return;
        if (pendingUserTurnId) await this.releasePendingChatTurnsStillOwned(channelId, threadIdFromMsg, [pendingUserTurnId]);
        this.rejectHumanSend(channelId, threadIdFromMsg, acceptedSend);
      });
      return;
    }
    await dispatch;
  }

  private async applySupportSessionCapability(state: AgentGraphState, metadata?: Record<string, unknown>): Promise<void> {
    const policy = new SupportSessionPolicy();
    const supportSessionId = policy.sessionForTurn(state.metadata.supportSessionId, metadata?.supportSessionId);
    if (supportSessionId) {
      const supportTabTools = policy.remoteToolNames(SUPPORT_TOOL_NAMES);
      state.metadata.supportSessionId = supportSessionId;
      state.metadata.allowedToolNames = supportTabTools;
      state.metadata.supportContext = policy.remoteContext();
      (state as any).llmTools = await Promise.all(supportTabTools.map(name => toolRegistry.convertToolToLLM(name)));
    }
  }

  /** Never run another conversation's turn inside the caller's container/transport scope. */
  dispatchToAgent(...args: DispatchToAgentArgs): Promise<AgentInboxDeliveryReceipt> {
    return AmbientAgentScope.active()
      ? AmbientAgentScope.exit(() => this.dispatchToAgentInScope(...args))
      : this.dispatchToAgentInScope(...args);
  }

  private dispatchToAgentInScope(channelId: string, triggerType: string, message: string, threadIdFromMsg?: string, scopedWorkflowId?: string, overrideAgentId?: string, inputSource?: string, metadata?: Record<string, any>, decisionInputs?: DecisionAnswerDeliveryInput[], relayController?: AbortController, heartbeat?: ChatHeartbeatDeliveryOptions, onGraphStart?: () => void, onCompletionWakeHandedOff?: (entries: PendingCompletion[]) => void, onCompletionWakeAcknowledged?: (entries: PendingCompletion[]) => void): Promise<AgentInboxDeliveryReceipt> {
    const threadId = threadIdFromMsg || nextThreadId();
    const key = this.abortKey(channelId, threadId);
    const controller = relayController ?? new AbortController();
    if (typeof metadata?.pendingUserTurnId === 'string') {
      this.addPendingChatTurnToController(controller, key, metadata.pendingUserTurnId);
    }
    const waiters = this.readinessWaits.get(key) ?? new Set<AbortController>();
    waiters.add(controller);
    this.readinessWaits.set(key, waiters);
    const run = (async(): Promise<AgentInboxDeliveryReceipt> => {
      const gates = this.heartbeatTurnGates ??= new Map<string, ChatHeartbeatTurnGate>();
      const currentGate = gates.get(threadId) ?? new ChatHeartbeatTurnGate();
      gates.set(threadId, currentGate);
      let gate: ChatHeartbeatTurnGate | undefined = currentGate;
      let releaseTurn: (() => void) | undefined;
      try {
        const automatic = inputSource === 'system' || channelId === HEARTBEAT_CHANNEL_ID || metadata?.source === 'system_resume';
        if (heartbeat) {
          const signal = heartbeat.readinessSignal ? AbortSignal.any([controller.signal, heartbeat.readinessSignal]) : controller.signal;
          await waitForAutomaticAgentExecution(signal);
          if (!heartbeat.canDispatch?.()) return 'deferred';
          if (this.injectHeartbeatIntoActiveOwner(channelId, threadId, message, metadata)) return 'accepted';
          if (this.hasParentInputRun(channelId, threadId)) {
            if (!currentGate.idle) {
              currentGate.queueHeartbeat({ channelId, triggerType, message, threadId, scopedWorkflowId,
                overrideAgentId, inputSource, metadata, options: heartbeat });
              return 'accepted';
            }
            return 'deferred';
          }
          // Busy is a routing hint only. When no local owner is active, the
          // ordinary heartbeat path below is still allowed to claim this turn.
        } else await AgentReadinessStatus.wait(automatic ? waitForAutomaticAgentExecution : agentExecutionReadiness.wait.bind(agentExecutionReadiness), controller.signal, (content, status) => {
          this.emitMessage(channelId, 'assistant_message', {
            content, ...status, role: 'assistant', kind: 'progress', thread_id: threadId,
          });
          return Promise.resolve();
        });
        if (controller.signal.aborted || agentExecutionReadiness.draining) return 'deferred';
        if (heartbeat) {
          releaseTurn = currentGate.beginHeartbeat();
          if (!releaseTurn) {
            if (!heartbeat.canDispatch?.()) return 'deferred';
            currentGate.queueHeartbeat({ channelId, triggerType, message, threadId, scopedWorkflowId,
              overrideAgentId, inputSource, metadata, options: heartbeat });
            return 'accepted';
          }
        } else {
          // Keep the original payload and its receipt pending until the
          // heartbeat has finished touching shared graph/response state.
          releaseTurn = currentGate.beginOrdinaryTurn();
          const heartbeatSettled = currentGate.waitForHeartbeat(controller.signal);
          if (heartbeatSettled) {
            await heartbeatSettled;
            if (controller.signal.aborted || agentExecutionReadiness.draining) {
              // Completion dispatch may already own its entries; return them
              // quietly rather than resurrecting a thread that just stopped.
              if (metadata?.source === 'sub_agent_completion' && Array.isArray(metadata.completionEntries)) {
                for (const entry of metadata.completionEntries) requeueAgentCompletionQuietly(channelId, threadId, entry);
              }
              return 'deferred';
            }
            if (metadata?.humanSend && this.cancelledHumanSend(channelId, threadId, metadata.humanSend)) return 'deferred';
          }
        }
        if (metadata?.humanSend && this.cancelledHumanSend(channelId, threadId, metadata.humanSend)) return 'deferred';
        const guardedHeartbeat = heartbeat && {
          ...heartbeat,
          canDispatch: () => !controller.signal.aborted && !agentExecutionReadiness.draining && heartbeat.canDispatch?.() === true,
        };
        return await this.executeReadyTurn(channelId, triggerType, message, threadIdFromMsg ?? threadId, scopedWorkflowId, overrideAgentId, inputSource, metadata, decisionInputs, relayController?.signal, guardedHeartbeat, currentGate, onGraphStart, onCompletionWakeHandedOff, onCompletionWakeAcknowledged);
      } catch (error: any) {
        if (error?.name === 'AbortError') return 'deferred';
        throw error;
      } finally {
        // A dispatch that only queued behind an existing owner must not drain
        // and recursively redispatch that queue; the owning turn flushes it.
        const unconsumedHeartbeats = releaseTurn ? currentGate.takeQueuedHeartbeats() : [];
        releaseTurn?.();
        if (gate?.idle) this.heartbeatTurnGates?.delete(threadId);
        waiters.delete(controller);
        if (!waiters.size) this.readinessWaits.delete(key);
        if (this.pendingChatTurnIdsNeedingRecoveryRetry.delete(key)) this.schedulePendingChatTurnRecoveryRetry();
        const humanSend = metadata?.humanSend as HumanSendDispatch | undefined;
        if (humanSend
            && this.humanSendIds(humanSend).some(sendId =>
              this.cancelledHumanSends.has(this.humanSendKey(channelId, threadId, sendId)))) {
          this.schedulePendingChatTurnRecoveryRetry();
        }
        const pendingQuotaWait = (GraphRegistry.get(threadId)?.state.metadata as any)?.quotaWait as { providerId?: unknown; accountRef?: unknown } | undefined;
        if (!heartbeat && typeof pendingQuotaWait?.providerId === 'string') {
          void this.quotaWaitResume?.resumeIfClear(
            pendingQuotaWait.providerId,
            typeof pendingQuotaWait.accountRef === 'string' ? pendingQuotaWait.accountRef : undefined,
          ).catch(error => console.warn('[BackendGraphWS] Could not reconcile a cleared quota wait after dispatch.', error));
        }
        const deliverableHeartbeats = unconsumedHeartbeats.filter(item => item.options.canDispatch?.() !== false);
        if (deliverableHeartbeats.length) {
          const latest = deliverableHeartbeats.at(-1)!;
          const content = deliverableHeartbeats.map(item => item.message).join('\n\n');
          void this.dispatchToAgent(latest.channelId, latest.triggerType, content, latest.threadId,
            latest.scopedWorkflowId, latest.overrideAgentId, latest.inputSource,
            { ...latest.metadata, source: latest.metadata?.source || 'agent_heartbeat' }, undefined, undefined, latest.options)
            .catch(err => console.error('[BackendGraphWS] Failed to hand off a queued heartbeat:', err));
        }
      }
    })();
    this.dispatchedRuns.add(run);
    run.finally(() => this.dispatchedRuns.delete(run)).catch(() => undefined);
    if (!threadIdFromMsg) this.emitMessage(channelId, 'thread_created', { threadId });
    return run;
  }

  /**
   * Delivers input that reached dispatch for a runner-owned thread to that
   * runner instead: inject into its live state and wake() it (latched when its
   * waiter is not registered yet). Heartbeats never wake a runner (wake never
   * bursts); they are deferred like any heartbeat that finds a live owner.
   */
  private async routeIntoOwningRunner(channelId: string, threadId: string, message: string,
    metadata: Record<string, any> | undefined, heartbeat: boolean, restartTurn: boolean): Promise<AgentInboxDeliveryReceipt> {
    console.warn(`[BackendGraphWS] Refused a second turn for runner-owned thread ${ threadId } (source=${ String(metadata?.source ?? 'unknown') }); routing the input to its live runner.`);
    if (heartbeat) return 'deferred';
    const state = GraphRegistry.get(threadId)?.state;
    // A restart-recovery turn, or any input for a runner already interrupted by
    // sleep/restart, must never be swallowed by that dying runner: defer so the
    // recovery scheduler retries once the old runner's claim is released.
    if (restartTurn || (state?.metadata as any)?.runtimeInterrupted) {
      console.warn(`[BackendGraphWS] Deferred ${ restartTurn ? 'restart-recovery' : 'interrupted-runner' } input for thread ${ threadId } until its old runner releases the claim.`);
      return 'deferred';
    }
    if (metadata?.source === 'sub_agent_completion' && Array.isArray(metadata.completionEntries)) {
      for (const entry of metadata.completionEntries as PendingCompletion[]) requeueAgentCompletionQuietly(channelId, threadId, entry);
      return await this.delegatedCompletionHandoff.deliver(channelId, threadId, state as any) ? 'accepted' : 'deferred';
    }
    const inboxIds = Array.isArray(metadata?.inboxMessageIds) ? metadata.inboxMessageIds.map(String) : [];
    const jobMessageIds = [metadata?.jobMessageId, ...(Array.isArray(metadata?.jobMessageIds) ? metadata.jobMessageIds : [])]
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    const kind: ParentInputWaitKind = inboxIds.length ? 'agent_inbox' : 'orchestrator';
    const injected = state && message.trim()
      ? this.injectActiveParentInput(channelId, threadId, kind, message,
        { ...metadata, inputSource: metadata?.inputSource || 'system' }, inboxIds.length ? inboxIds : jobMessageIds)
      : false;
    agentJobLifecycle.wake(threadId);
    return injected ? 'accepted' : 'deferred';
  }

  private async executeReadyTurn(channelId: string, triggerType: string, message: string, threadIdFromMsg?: string, scopedWorkflowId?: string, overrideAgentId?: string, inputSource?: string, metadata?: Record<string, any>, decisionInputs?: DecisionAnswerDeliveryInput[], relaySignal?: AbortSignal, heartbeat?: ChatHeartbeatDeliveryOptions, heartbeatGate?: ChatHeartbeatTurnGate, onGraphStart?: () => void, onCompletionWakeHandedOff?: (entries: PendingCompletion[]) => void, onCompletionWakeAcknowledged?: (entries: PendingCompletion[]) => void): Promise<AgentInboxDeliveryReceipt> {
    const answerInputs = decisionInputs ?? [];
    const decisionTurn = answerInputs.length > 0;
    const restartTurn = inputSource === 'system' && metadata?.source === 'runtime_restart_recovery';
    const guardInputSource = typeof inputSource === 'string' && inputSource
      ? inputSource
      : typeof metadata?.inputSource === 'string' && metadata.inputSource
        ? metadata.inputSource
        : '';
    const humanInput = this.isHumanRunInput(metadata, decisionTurn, inputSource);
    if (decisionTurn && threadIdFromMsg && this.decisionThreadOwned(channelId, threadIdFromMsg)) return 'deferred';
    // Last-resort fence: a live spawn_agent runner owns this thread, so no
    // producer may start a second turn (and container) for it.
    if (threadIdFromMsg && agentJobLifecycle.isRunnerOwned(threadIdFromMsg)) {
      return this.routeIntoOwningRunner(channelId, threadIdFromMsg, message, metadata, Boolean(heartbeat), restartTurn);
    }
    // A hidden delegated task that is mid-run but has no runner here (its
    // runner died, or this is the instant between a park and its resume) is
    // never an ordinary chat thread. Only its restart/decision recovery turn,
    // which restores its identity, may run it; anything else would start a
    // second copy as some other agent (G5). Checked before any inbox entry is
    // claimed, so the deferred input stays queued for that owner.
    if (threadIdFromMsg && !decisionTurn && !restartTurn) {
      const runningHidden = await parkedAgentRehydrator.runningHiddenTask?.(threadIdFromMsg);
      if (runningHidden && !agentJobLifecycle.isDormantWakeTurn(runningHidden.jobId, runningHidden.taskIndex)) {
        if (agentJobLifecycle.isRunnerOwned(threadIdFromMsg)) {
          return this.routeIntoOwningRunner(channelId, threadIdFromMsg, message, metadata, Boolean(heartbeat), restartTurn);
        }
        if (!humanInput || !runningHidden.agentId) {
          console.warn(`[BackendGraphWS] Deferred a turn for running hidden task ${ runningHidden.jobId }#${ runningHidden.taskIndex } on thread ${ threadIdFromMsg } with no live runner (source=${ String(metadata?.source ?? 'unknown') }).`);
          return 'deferred';
        }
        // A human typing into the opened thread still runs as the task's own agent, never a default persona.
        overrideAgentId = runningHidden.agentId;
      }
    }
    const knownTerminalTask = threadIdFromMsg && !humanInput
      ? await parkedAgentRehydrator.terminalDelegatedTask(threadIdFromMsg)
      : undefined;
    const wasActiveForWorkerMapping = !!threadIdFromMsg && this.hasActiveRun(channelId, threadIdFromMsg);
    const completionConsumption = new CompletionConsumptionRecorder();
    const { getModelProviderService } = await import('./ModelProviderService');
    const modelProvider = getModelProviderService();
    if ((!modelProvider.isInitialized() || !modelProvider.getPrimaryProvider().trim()) && !knownTerminalTask) {
      if (channelId === HEARTBEAT_CHANNEL_ID) {
        console.info('[BackendGraphWS] Skipped heartbeat: no AI provider is connected');
        return 'failed';
      }
      this.emitMessage(channelId, 'assistant_message', {
        content: 'No AI model is connected yet. Connect Claude, ChatGPT, Grok or an API key to start chatting.',
        role: 'assistant', kind: 'notice', thread_id: threadIdFromMsg,
      });
      firstRunTrace('chat', 'chat blocked before launch', { reason: 'no-ai-provider', channelId });
      return 'failed';
    }
    // Use the frontend's threadId if provided (maintains conversation).
    // Otherwise create a new one and notify the frontend via thread_created.
    const isNewThread = !threadIdFromMsg;
    const threadId = threadIdFromMsg || nextThreadId();
    // A heartbeat is disposable until its final admission fence. Leave queued
    // child results to completion dispatch or the normal post-turn continuation.
    if (!heartbeat && !decisionTurn && !restartTurn && metadata?.source !== 'sub_agent_completion') {
      const pendingCompletions = takeAgentCompletions(channelId, threadId);
      if (pendingCompletions.length) {
        metadata = {
          ...metadata,
          completionEntries: pendingCompletions,
          renderCompletionEntries: true,
        };
      }
    }

    const explicitAgentId = typeof overrideAgentId === 'string' ? overrideAgentId.trim() : '';
    const defaultAgentId = await getAgentIdForTrigger(triggerType) || channelId;
    let agentId = explicitAgentId || defaultAgentId;
    let newRoute: RoutableAgent | null = null;
    const threadModelSelection = new ThreadModelOverridePolicy().parse(metadata as Record<string, unknown> | undefined);

    // Default is resolved from Preferences on every turn. It is not a snapshot of the legacy
    // primary slot or of whatever Preferences happened to contain when the thread was created.
    if (!explicitAgentId && threadModelSelection.mode === 'default' && channelId === SULLA_DESKTOP_CHANNEL_ID && triggerType === 'sulla-desktop') {
      const routedAgent = await resolveDefaultRouteAgent();
      agentId = routedAgent.graphAgentId;
      newRoute = routedAgent;
    }

    // Explicit persona picks always win. A new chat opens on the selected agent or the
    // New chats default. A thread that already carries a stored route keeps it.
    else if (!explicitAgentId && channelId === SULLA_DESKTOP_CHANNEL_ID && triggerType === 'sulla-desktop') {
      const liveState = GraphRegistry.get(threadId)?.state;
      const priorState = liveState ?? await loadThreadState(threadId);
      const rememberedAgentId = String((priorState?.metadata as any)?.routedAgentId || '').trim();
      if (rememberedAgentId) agentId = rememberedAgentId;
    }

    let state: AgentGraphState | undefined;
    let parkedIdentity: Awaited<ReturnType<typeof parkedAgentRehydrator.resolve>> = null;
    let turnCompletions: PendingCompletion[] = [];
    let turnConsumedInput = false;
    let inputAppended = false;
    let parkedForQuotaWait = false;
    let loopGuardRejected = false;
    const loopGuardInputMessageIds = new Set<string>();
    let turnTiming: TurnTiming | undefined;
    let turnTimingLifecycle: TurnTimingDispatchLifecycle | undefined;
    let turnOutcome: TurnTimingOutcome = 'ok';
    let threadStateSaved = false;
    let pendingTurnIdsAtRunRelease: string[] = [];
    const abortKey = this.abortKey(channelId, threadId);
    let runAbort: AbortService | undefined, relayAbortBridge: AbortSignalBridge | undefined;
    // Set only for a dormant parked job (no live in-process waiter) this turn
    // is waking. Re-parked in the finally block if the turn ends without the
    // job completing, so job/task status stays truthful for the turn's whole
    // duration rather than lying 'parked' while it is actually executing.
    let wakeTurnToRepark: { jobId: string; taskIndex: number } | undefined;

    const isCurrentRun = () => (!(decisionTurn || restartTurn || heartbeat) || !!runAbort) && this.activeAborts.get(abortKey) === runAbort;
    const assertDecisionOwner = () => {
      if (relaySignal?.aborted || ((decisionTurn || restartTurn) && (!isCurrentRun() || runAbort?.signal.aborted))
        || (heartbeat && runAbort?.signal.aborted)) {
        const interrupted = new Error(heartbeat ? 'Heartbeat interrupted' : 'Answer delivery interrupted'); interrupted.name = 'AbortError'; throw interrupted;
      }
    };

    try {
      const wakeClaim = restartTurn ? metadata?.runtimeWakeRecovery as RuntimeWakeRecoveryClaim | undefined : undefined;
      parkedIdentity = await parkedAgentRehydrator.resolve(threadId, decisionTurn, wakeClaim);
      const restartIdentityValid = Boolean(parkedIdentity && parkedIdentity.job.jobId === metadata?.delegatedJobId &&
        parkedIdentity.taskIndex === metadata?.delegatedTaskIndex && (parkedIdentity.task.generation ?? 1) === metadata?.generation &&
        parkedIdentity.task.status === 'running' && !parkedIdentity.task.returnedAt && !(await this.hasPendingDecision(threadId)));
      if (restartTurn && !restartIdentityValid && !knownTerminalTask
          && !(await parkedAgentRehydrator.terminalDelegatedTask(threadId))) return 'deferred';
      if (heartbeat && !heartbeat.canDispatch?.()) return 'deferred';
      if (heartbeat && this.hasParentInputRun(channelId, threadId)) {
        if (this.injectHeartbeatIntoActiveOwner(channelId, threadId, message, metadata)) return 'accepted';
        heartbeatGate?.queueHeartbeat({ channelId, triggerType, message, threadId, scopedWorkflowId,
          overrideAgentId, inputSource, metadata, options: heartbeat });
        return 'accepted';
      }
      if (heartbeat && (metadata?.delegatedJobId
        ? parkedIdentity?.job.jobId !== metadata.delegatedJobId || parkedIdentity?.taskIndex !== metadata.delegatedTaskIndex
        : !!parkedIdentity) && !knownTerminalTask
          && !(await parkedAgentRehydrator.terminalDelegatedTask(threadId))) return 'deferred';
      const result = await GraphRegistry.getOrCreateAgentGraph(parkedIdentity?.agentId ?? agentId, threadId) as { graph: any; state: AgentGraphState };
      const graph = result.graph;
      state = result.state;
      if (decisionTurn || restartTurn) {
        if (this.decisionThreadOwned(channelId, threadId)) return 'deferred';
        if (restartTurn && (this.recoveryAbort.signal.aborted || this.deliveringDecisionThreads.has(threadId))) return 'deferred';
        runAbort = new AbortService();
        if (typeof metadata?.pendingUserTurnId === 'string') this.addPendingChatTurnToRun(runAbort, abortKey, metadata.pendingUserTurnId);
        this.activeAborts.set(abortKey, runAbort); agentJobProvider.workSleepPrevention.chatRunStarted(abortKey);
      }

      if (restartTurn && metadata?.source !== 'sub_agent_completion') {
        const pendingCompletions = takeAgentCompletions(channelId, threadId);
        if (pendingCompletions.length) {
          completionConsumption.recordInjected(pendingCompletions);
          metadata = {
            ...metadata,
            completionEntries: pendingCompletions,
            renderCompletionEntries: true,
          };
        }
      }

      if (parkedIdentity && parkedAgentRehydrator.apply(state, parkedIdentity) === false) {
        // A runner claimed the thread while this turn resolved it: its state is
        // the runner's. Hand the input to the runner instead of running a copy.
        if (metadata?.source !== 'sub_agent_completion' && Array.isArray(metadata?.completionEntries)) {
          for (const entry of metadata.completionEntries as PendingCompletion[]) requeueAgentCompletionQuietly(channelId, threadId, entry);
        }
        const routed = await this.routeIntoOwningRunner(channelId, threadId, message, metadata, Boolean(heartbeat), restartTurn);
        metadata = { ...metadata, completionEntries: [] };
        return routed;
      }
      this.observeDefaultSullaChat({
        channelId, threadId, agentId: parkedIdentity?.agentId ?? agentId, humanSend: !!metadata?.humanSend || metadata?.workerMappingNewHumanTurn === true,
        acceptedSeq: typeof metadata?.humanTurnAcceptedSeq === 'number' ? metadata.humanTurnAcceptedSeq : this.humanTurnSequence?.next() ?? Date.now(),
      });

      if (newRoute) {
        applyThreadAgentRoute(state, newRoute);
        // Persist before execution so a renderer refresh or process interruption
        // cannot lose the sticky route chosen for this thread.
        await saveThreadState(state);
        assertDecisionOwner();
      }

      // A support tab supplies an opaque session id every turn. Resolve the
      // fixed tool set here rather than trusting renderer-provided names. If an
      // active session ends, the tab omits the id and the old capability is
      // synchronously removed before this turn can execute.
      await this.applySupportSessionCapability(state, metadata);
      assertDecisionOwner();

      // A saved/cached thread carries a historical copy of its agent config.
      // Run-location is deployment policy, so resolve it from the canonical row
      // on every dispatch before applying an explicit per-turn override.
      const currentDefinition = await agentDefinitionService.findBySlug(agentId);
      assertDecisionOwner();
      if (currentDefinition && (!parkedIdentity || !state.metadata.agent?.runLocation)) {
        state.metadata.agent = {
          ...(state.metadata.agent ?? {}),
          runLocation: currentDefinition.run_location,
        };
      }

      // Model choices from the chat picker are scoped to this thread state;
      // they never mutate ModelProviderService or global settings.
      state.metadata.agent = new ThreadModelOverridePolicy().apply(state.metadata.agent as any, threadModelSelection);
      if (metadata?.workerMappingNewHumanTurn && threadModelSelection.mode !== 'unchanged') (state.metadata as any).workerModelChatOverride = threadModelSelection.mode === 'explicit';

      if (metadata?.runLocation === 'vm' || metadata?.runLocation === 'container') {
        state.metadata.agent = { ...(state.metadata.agent ?? {}), runLocation: metadata.runLocation };
      }

      // Heartbeats are disposable while a provider is parked: skip them before
      // appending a synthetic user message or recording a delivered beat.
      if (heartbeat && (state.metadata as any).quotaWait && await this.recordedQuotaWait(state)) return 'deferred';

      // Notify frontend of the threadId so it can maintain the conversation
      if (isNewThread) {
        this.wsService.send(channelId, {
          type:      'thread_created',
          data:      { threadId },
          timestamp: Date.now(),
        });
      }

      let deferredStalls: PendingCompletion[] = [];
      let regularCompletions: PendingCompletion[] | undefined;
      let activeHandoffCompletionEntries: PendingCompletion[] = [];
      let renderCompletionEntries = false;
      let completionMessageIncludesRegularEntries = false;
      let separateCompletionInputs = false;
      if (!decisionTurn && Array.isArray(metadata?.completionEntries)) {
        const claimed: PendingCompletion[] = metadata.completionEntries;
        const entries = claimed.some(entry => entry.noticeKind === 'stall')
          ? await completionInboxStore.currentEntries(channelId, threadId, claimed) : claimed;
        metadata = { ...metadata, completionEntries: entries };
        activeHandoffCompletionEntries = entries;
        renderCompletionEntries = Boolean(metadata.renderCompletionEntries);
        if (!entries.length && metadata.source === 'sub_agent_completion' && !message && !metadata.attachments?.length && !metadata.fileReferences?.length) return 'accepted';
        deferredStalls = entries.filter(entry => CompletionKey.isStall(entry));
        regularCompletions = entries.filter(entry => !CompletionKey.isStall(entry));
        separateCompletionInputs = Boolean(metadata.renderCompletionEntries) &&
          (metadata.source !== 'sub_agent_completion' || regularCompletions.length > 1 || Boolean(message));
        if (metadata.renderCompletionEntries && !separateCompletionInputs) {
          message = [message, formatCompletionBatch(regularCompletions)].filter(Boolean).join('\n\n');
          completionMessageIncludesRegularEntries = true;
          if (!metadata.inputProducerId && regularCompletions.length === 1) {
            metadata.inputProducerId = CompletionKey.inputProducerId(regularCompletions[0]);
          }
        }
        if (separateCompletionInputs) delete metadata.completionEntries;
        delete metadata.renderCompletionEntries;
      }

      if (heartbeat && !heartbeat.canDispatch?.()) return 'deferred';
      if (heartbeat && this.hasParentInputRun(channelId, threadId)) {
        if (this.injectHeartbeatIntoActiveOwner(channelId, threadId, message, metadata)) return 'accepted';
        heartbeatGate?.queueHeartbeat({ channelId, triggerType, message, threadId, scopedWorkflowId,
          overrideAgentId, inputSource, metadata, options: heartbeat });
        return 'accepted';
      }

      // Completion and orchestrator wakes are accumulated instead of
      // superseding the active parent. Human/new-turn messages still replace
      // the prior turn. An orchestrator wake (source 'orchestrator_job_message',
      // from wakeParkedAgent) has nothing to re-enqueue here — its message was
      // already written to agent_job_messages by the caller before this
      // dispatch, and the finally block below redelivers anything still
      // pending once the active run ends.
      if ((metadata?.source === 'sub_agent_completion' || metadata?.source === 'orchestrator_job_message' || metadata?.source === 'agent_inbox') && this.activeAborts.has(abortKey) && (!decisionTurn || !isCurrentRun())) {
        const kind: ParentInputWaitKind = metadata.source === 'sub_agent_completion' ? 'completion'
          : metadata.source === 'orchestrator_job_message' ? 'orchestrator' : 'agent_inbox';
        const completionEntries = kind === 'completion'
          ? activeHandoffCompletionEntries.length ? activeHandoffCompletionEntries : metadata.completionEntries ?? []
          : [];
        const ids = kind === 'completion' ? completionEntries.map((entry: PendingCompletion) => CompletionKey.of(entry))
          : kind === 'orchestrator' ? [metadata.jobMessageId, ...(Array.isArray(metadata.jobMessageIds) ? metadata.jobMessageIds : [])].filter((id: unknown): id is string => typeof id === 'string')
            : (Array.isArray(metadata.inboxMessageIds) ? metadata.inboxMessageIds : []).filter((id: unknown): id is string => typeof id === 'string');
        const entriesToRender = completionMessageIncludesRegularEntries
          ? completionEntries.filter((entry: PendingCompletion) => CompletionKey.isStall(entry))
          : completionEntries;
        const activeHandoffMessage = kind === 'completion' && renderCompletionEntries
          ? [String(message ?? ''), formatCompletionBatch(entriesToRender)].filter(Boolean).join('\n\n')
          : String(message ?? '');
        // A metadata-only empty completion steer is not a handoff. Leave its
        // claim for the normal capped retry path rather than waking the model
        // with an empty user message.
        const injected = kind === 'completion' && !activeHandoffMessage.trim()
          ? false
          : await this.injectActiveParentInput(channelId, threadId, kind, activeHandoffMessage, metadata, ids, completionEntries);
        if (injected && kind === 'completion') onCompletionWakeHandedOff?.(completionEntries);
        if (!injected && kind === 'completion' && !onCompletionWakeHandedOff) {
          // Other callers keep their existing quiet requeue semantics. The
          // completion-wake flight applies capped retry after its receipt settles.
          for (const entry of completionEntries) requeueAgentCompletionQuietly(channelId, threadId, entry);
        }
        return 'deferred';
      }
      // Keep completion claims owned while the graph runs. Active steers are
      // acknowledged by their provider-boundary callback; ordinary completion
      // inputs are committed only after the graph actually consumes them.
      // Split completion messages are appended to state later, so track those
      // claims here before execution too.
      turnCompletions = decisionTurn ? [] : [
        ...this.claimedCompletionEntries(state, metadata),
        ...(separateCompletionInputs ? (regularCompletions ?? []) : []),
      ];
      for (const entry of turnCompletions) completionConsumption.recordInjected([entry]);
      if (metadata?.source !== 'sub_agent_completion') setCompletionInboxStopped(channelId, threadId, false);

      // Only a dormant parked TASK — no live in-process waiter held this
      // abortKey, or this dispatch would have returned just above — is
      // flipped running for the turn's duration. Re-parked in the finally
      // block unless the turn completes the job via return_result. Checked
      // on the task, not the job's rollup status: a sibling task can keep
      // the job itself 'running' while this one task is individually parked.
      if (parkedIdentity && parkedIdentity.task.status === 'parked') {
        await agentJobLifecycle.beginWakeTurn(parkedIdentity.job.jobId, parkedIdentity.taskIndex);
        wakeTurnToRepark = { jobId: parkedIdentity.job.jobId, taskIndex: parkedIdentity.taskIndex };
        assertDecisionOwner();
      }

      if (heartbeat && !heartbeat.canDispatch?.()) {
        if (wakeTurnToRepark) {
          const claim = wakeTurnToRepark;
          wakeTurnToRepark = undefined;
          await agentJobLifecycle.endDormantWakeTurn(claim.jobId, claim.taskIndex);
        }
        return 'deferred';
      }
      if (heartbeat && this.hasParentInputRun(channelId, threadId, state)) {
        if (wakeTurnToRepark) {
          const claim = wakeTurnToRepark;
          wakeTurnToRepark = undefined;
          await agentJobLifecycle.endDormantWakeTurn(claim.jobId, claim.taskIndex);
        }
        if (this.injectHeartbeatIntoActiveOwner(channelId, threadId, message, metadata, state)) return 'accepted';
        heartbeatGate?.queueHeartbeat({ channelId, triggerType, message, threadId, scopedWorkflowId,
          overrideAgentId, inputSource, metadata, options: heartbeat });
        return 'accepted';
      }

      // Abort any prior run still in flight FOR THIS SAME THREAD before
      // starting a new one. Per-thread (not per-channel) so multiple chat
      // tabs sharing the same WebSocket channel can run in parallel.
      // Rapid double-sends from the same tab still get coalesced because
      // they share a thread id.
      if ((decisionTurn || restartTurn) && (!isCurrentRun() || runAbort?.signal.aborted)) return 'deferred';
      const prior = this.activeAborts.get(abortKey);
      if (prior && prior !== runAbort) {
        try {
          prior.abort();
        } catch {
          // already aborted
        }
        this.activeAborts.delete(abortKey);
      }

      // Create abort service for this run.
      // Set state first so stop_run can't race between activeAborts and state.
      const abort = runAbort ?? new AbortService();
      runAbort = abort; if (relaySignal) relayAbortBridge = new AbortSignalBridge(relaySignal, abort);
      if (typeof metadata?.pendingUserTurnId === 'string') this.addPendingChatTurnToRun(abort, abortKey, metadata.pendingUserTurnId);
      state.metadata.options.abort = abort;
      delete state.metadata.reportingDecisionFollowUp;
      this.activeAborts.set(abortKey, abort);
      chatHeartbeatProvider.scheduler().activity(threadId, true);
      agentJobProvider.workSleepPrevention.chatRunStarted(abortKey);
      this.activeCompletionConsumptions.set(abortKey, completionConsumption);
      const initialSteerRevision = state.metadata.reportingSteerRevision;
      this.resumeContexts.set(abortKey, {
        channelId, triggerType, threadId, scopedWorkflowId, overrideAgentId, inputSource,
      });
      acquireChatActivity(`graph:${ abortKey }`);
      // A turn starting is activity: a delegated tab that sat idle waiting on
      // its human must not read as a dead run the moment it wakes.
      RunActivity.touch(state.metadata);

      // Route responses back to the originating channel
      state.metadata.wsChannel = channelId;
      // Only turns initiated by the Desktop renderer's visible chat may emit
      // inline file cards. This is a trusted server-side signal; mobile relay,
      // relayed turns, chat-completions API calls, and sub-agents never qualify.
      (state.metadata as any).desktopChatVisible = channelId === SULLA_DESKTOP_CHANNEL_ID
        && triggerType === 'sulla-desktop'
        && metadata?.relayed !== true
        && (state.metadata as any).isSubAgent !== true
        && (state.metadata as any).userVisibleBrowser !== false;
      // Relayed organization turns are explicitly marked so BaseTool can
      // require approval for writes while still running as this Desktop's user.
      (state.metadata as any).relayed = metadata?.relayed === true;

      // Scope workflow tools to a specific workflow (e.g. when chatting from workflow editor)
      if (scopedWorkflowId) {
        (state.metadata as any).scopedWorkflowId = scopedWorkflowId;
      }

      // Track input modality so downstream nodes can adapt (e.g. voice → TTS).
      // Reset each dispatch so keyboard messages don't inherit a prior voice flag.
      (state.metadata as any).inputSource = inputSource || 'keyboard';
      // Content-free trace id of a spoken turn; BaseNode/SpeakExtractor stamp
      // their [VoiceTrace] spans with it. Reset per dispatch like inputSource.
      (state.metadata as any).voiceTurnId = cleanVoiceTurnId(metadata?.voiceTurnId);

      // Inter-agent wake: propagate replyToThread so ChannelTagExtractor on this
      // agent can include toThreadId when routing responses back to the caller.
      if (decisionTurn) {
        const { decisionService } = await import('./DecisionService');
        const started = await decisionService.startAnswers(answerInputs, threadId);
        if (started.length !== answerInputs.length || !isCurrentRun() || runAbort?.signal.aborted) {
          await decisionService.finishAnswers(answerInputs, threadId, false);
          return 'deferred';
        }
      }

      if (metadata?.replyToThread) {
        (state.metadata as any).replyToThread = String(metadata.replyToThread);
      }

      // Append user message — include image attachments as content blocks if present
      const attachments = metadata?.attachments as any[] | undefined;
      const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
      const files = Array.isArray(metadata?.fileReferences) ? metadata.fileReferences : [];
      const fileContext = files.length ? `\n\n<attached_files>\n${ files.map((file:any) => `- ${ file.name ?? file.path } · file ${ file.fileId } · version ${ file.versionId } · path ${ file.path }`).join('\n') }\nWhen returning one of these files, include a sulla-file:// link with fileId, version, path, and name query parameters so Desktop renders a durable file card.\n</attached_files>` : '';
      const contextualMessage = `${ message }${ fileContext }`;
      const messageContent: any = hasAttachments
        ? [
          { type: 'text', text: contextualMessage },
          ...attachments.filter((a: any) => a?.type === 'image' && a?.source?.type === 'base64'),
        ]
        : contextualMessage;

      const humanSend = metadata?.humanSend as HumanSendDispatch | undefined;
      if (humanSend && this.cancelledHumanSend(channelId, threadId, humanSend)) return 'deferred';

      DeferredStallInput.beginDispatch(state);
      if (deferredStalls.length) {
        const message = {
          id: nextMessageId(), role: 'user', content: '', timestamp: Date.now(),
          metadata: DeferredStallInput.metadata(channelId, threadId, deferredStalls),
        } as any;
        state.messages.push(message);
        loopGuardInputMessageIds.add(message.id);
      }
      if (separateCompletionInputs && regularCompletions?.length) {
        for (const id of this.appendCompletionInputs(state, regularCompletions)) loopGuardInputMessageIds.add(id);
      }
      const appendMainInput = !separateCompletionInputs || Boolean(contextualMessage) || hasAttachments || Boolean(humanSend);
      if (appendMainInput && (!deferredStalls.length || contextualMessage || hasAttachments || humanSend)) {
        const suppliedParentInputWait = Array.isArray(metadata?.parentInputWait) ? metadata.parentInputWait as ParentInputWaitRecord[] : [];
        const jobMessageIds = metadata?.source === 'orchestrator_job_message'
          ? [metadata.jobMessageId, ...(Array.isArray(metadata.jobMessageIds) ? metadata.jobMessageIds : [])]
            .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0)
          : [];
        const generatedParentInputWait = suppliedParentInputWait.length === 0 && jobMessageIds.length > 0
          ? this.deferParentInputs('orchestrator', threadId, jobMessageIds, state)
          : [];
        const parentInputWait = suppliedParentInputWait.length ? suppliedParentInputWait : generatedParentInputWait;
        if (generatedParentInputWait.length) metadata = { ...metadata, parentInputWait: generatedParentInputWait };
        const pendingUserTurnId = typeof metadata?.pendingUserTurnId === 'string' ? metadata.pendingUserTurnId : undefined;
        const inputMessageId = pendingUserTurnId ?? (humanSend ? `user_${ humanSend.sendId }` : nextMessageId());
        const inputMessage = {
          id:        inputMessageId,
          role:      'user',
          content:   messageContent,
          timestamp: Date.now(),
          metadata:  {
            ...metadata,
            ...(humanSend ? { humanSendId: humanSend.sendId, humanSendIds: this.humanSendIds(humanSend), humanSendEnqueuedAtMs: humanSend.enqueuedAtMs } : {}),
            ...(pendingUserTurnId ? { pendingUserTurnId } : {}),
            ...(deferredStalls.length ? { completionEntries: regularCompletions } : {}),
            ...(parentInputWait.length ? { parentInputWait } : {}),
            source: metadata?.source || 'backend',
            inputSource: inputSource || 'keyboard',
          },
        } as any;
        loopGuardInputMessageIds.add(inputMessage.id);
        if (!(state.metadata as any).isSubAgent) (state.metadata as any).clientRunId = inputMessage.id;
        const existingInput = pendingUserTurnId ? state.messages.find((message: any) => message.id === inputMessageId) : undefined;
        if (existingInput) {
          // A replay uses the marker's exact message id. Keep the already
          // checkpointed message instead of appending a second copy.
        } else if (Array.isArray(metadata?.parentInputWait) && metadata.parentInputWait.length) {
          injectSteer(state as any, inputMessage, {
            recorder: this.parentInputWaitRecorder,
            onConsumed: this.parentInputAcknowledger(channelId, threadId, metadata.parentInputWait, metadata, completionConsumption),
          });
        } else DeferredStallInput.appendActionable(state, inputMessage);
        if (pendingUserTurnId) inputAppended = true;
        for (const record of generatedParentInputWait) this.parentInputWaitRecorder.injected(record);
        if (humanSend) this.acceptHumanSend(channelId, threadId, humanSend);
      }
      for (const id of this.appendQueuedHeartbeats(heartbeatGate, state)) loopGuardInputMessageIds.add(id);

      // A runtime interruption can resume without masquerading as human input.
      const resumeNodeId = state.metadata.waitingForUser === true || state.metadata.graphAbort === 'interrupted'
        ? String(state.metadata.currentNodeId || '').trim()
        : '';
      const shouldResumeFromCurrentNode = !!resumeNodeId &&
        resumeNodeId !== 'input_handler' &&
        resumeNodeId !== 'output';

      // Reset execution counters for this run (but NOT messages — those accumulate)
      this.prepareFreshTurn(state);
      delete state.metadata.graphAbort;

      const startNode = shouldResumeFromCurrentNode ? resumeNodeId : 'input_handler';
      const newHumanSelection = !parkedIdentity && metadata?.workerMappingNewHumanTurn && !wasActiveForWorkerMapping && !shouldResumeFromCurrentNode;
      if (newHumanSelection && ((state.metadata as any).workerModelRoute || state.metadata.inheritedResumeModel || (state.metadata as any).savedInheritedModel) && (state.metadata as any).delegatedJobId) {
        const terminal = await parkedAgentRehydrator.isTerminalDelegatedThread(threadId);
        assertDecisionOwner();
        if (terminal) detachTerminalWorkerChat(state);
      }
      if (newHumanSelection && !(state.metadata as any).delegatedJobId) {
        let route;
        if (!(state.metadata as any).workerModelChatOverride) {
          const leadRoute = agentId === 'account-manager' && channelId === SULLA_DESKTOP_CHANNEL_ID && !decisionTurn
            ? await (await import('./ProductOwnerWorkflow')).productOwnerWorkflow.productOwnerLeadRoute(threadId) : undefined;
          route = leadRoute ?? await workerModelRouting.newRoute(agentId);
        }
        assertDecisionOwner();
        installWorkerRoute(state, route);
      }
      // Front-door repair channels stay in the VM during the staged rollout,
      // even if an old client sends a container override or its bound agent row changes.
      // Nothing can run in the guest on the Sulla runtime; there every agent runs in a container.
      const runLocation = parkedIdentity && state.metadata.agent?.runLocation
        ? effectiveAgentRunLocation(state.metadata.agent.runLocation)
        : this.resolveRunLocation(state, channelId);

      if (decisionTurn) {
        const { decisionService } = await import('./DecisionService');
        const quotaAnswers = await Promise.all(answerInputs.map(input => decisionService.find(input.id)));
        if (quotaAnswers.length && quotaAnswers.every(record => Boolean(record?.payload?.quotaWait))) {
          // The notifier applies wait/switch/try-now directly. Do not spend a
          // provider run just to narrate the already-settled choice.
          await saveThreadState(state);
          await decisionService.finishAnswers(answerInputs, threadId, true);
          turnConsumedInput = true;
          completionConsumption.confirmSeen();
          return 'accepted';
        }
      }

      const quotaWait = (state.metadata as any).quotaWait ? await this.recordedQuotaWait(state) : undefined;
      if (quotaWait) {
        await this.parkQuotaWaitTurn({
          state, channelId, threadId, agentId, quotaWait, policy: this.quotaWaitPolicy!,
          parkedIdentity, heartbeat, turnCompletions, completionConsumption,
          emitGraphComplete: false,
        });
        turnConsumedInput = true;
        return 'accepted';
      }
      const tracedProvider = String(state.metadata.agent?.provider || '').trim();
      const runId = randomUUID();
      // Only actual peer inbox messages (local agent-to-agent or remote A2A)
      // consume the conversation-round budget. System wakes, completions,
      // lifecycle notices, orchestrator messages and delegated briefs do not.
      const agentOriginated = !humanInput
        && guardInputSource === 'system'
        && this.isPeerAgentInboxInput(metadata)
        && this.isPeerExchangeRun(state.messages, loopGuardInputMessageIds)
        && !metadata?.remoteA2aStop
        && !metadata?.remoteA2aSkip;
      const outputCounter = new TurnOutputCounter(state.metadata as any);
      const terminalTask = !humanInput ? await parkedAgentRehydrator.terminalDelegatedTask(threadId) : undefined;
      const guardStart: ChatRunStartDecision = this.getChatRunLoopGuard().beginRun({
        threadId,
        metadata: state.metadata as any,
        messages: state.messages,
        runId,
        humanInput,
        agentOriginated,
        outputCount: outputCounter.read(),
        terminalTask: terminalTask ? { jobId: terminalTask.jobId, taskIndex: terminalTask.taskIndex } : undefined,
      });
      if (!guardStart.shouldStart || !guardStart.ticket) {
        loopGuardRejected = true;
        const repeatedSteerIds = new Set(guardStart.repeatedSteerMessageIds ?? []);
        const repeatedSteers = state.messages.filter(message => typeof message.id === 'string' && repeatedSteerIds.has(message.id));
        for (const repeated of repeatedSteers) markSteerDelivered(repeated);
        this.removeLoopGuardInputMessages(state, loopGuardInputMessageIds);
        if (guardStart.stopNoticeRequired) await this.postChatRunGuardStopNotice(channelId, threadId, state, guardStart);
        await awaitSteerAcknowledgements({ messages: [...state.messages, ...repeatedSteers] });
        if (guardStart.reason === 'task-returned') {
          if (guardStart.alreadyAnswered) {
            turnConsumedInput = true;
            completionConsumption.confirmSeen();
          }
          return 'failed';
        }
        if (guardStart.alreadyAnswered || guardStart.reason === 'guard-stopped' || guardStart.reason === 'retry-backoff') {
          turnConsumedInput = true;
          completionConsumption.confirmSeen();
          return 'accepted';
        }
        return 'deferred';
      }
      firstRunTrace('chat', 'chat started', { providerId: tracedProvider || 'primary', runLocation, channelId });
      // Dispatch-time guess; BaseNode replaces it with the route the model call actually runs on.
      const timingRoute = new TurnTimingRouteLabel(cliPinnedModelId).route(tracedProvider, state.metadata.agent?.model);
      const timingContext = new TurnTimingDispatchContext(state.metadata as any, channelId, triggerType, HEARTBEAT_CHANNEL_ID);
      turnTiming = new TurnTiming({
        clock: new SystemTurnTimingClock(),
        perfLog: Logging.perf,
        runId,
        surface: timingContext.surface,
        provider: timingRoute.provider,
        model: timingRoute.model,
        threadId,
        jobId: timingContext.jobId,
        taskIndex: timingContext.taskIndex,
        startedAtMs: Date.now(),
      });
      turnTimingLifecycle = new TurnTimingDispatchLifecycle(turnTiming, state);
      (state.metadata as any).runId = runId;
      Object.defineProperty(state, '__turnTiming', { value: turnTiming, configurable: true, enumerable: false });
      // Only the claim-owned late-answer dispatch may attribute its reply.
      // Do not source this from client-provided chat metadata.
      if (decisionTurn && threadId && state.metadata.reportingSteerRevision === initialSteerRevision) {
        state.metadata.reportingDecisionFollowUp = { id: answerInputs[0].id, threadId };
      }
      if (runLocation === 'container') {
        await turnTimingLifecycle.executeGraph(() => this.runInConversationContainer(state!, channelId, threadId, () => { assertDecisionOwner(); onGraphStart?.(); return graph.execute(state, startNode) }, message => this.emitMessage(channelId, 'assistant_message', {
          content: message, role: 'assistant', kind: 'progress', thread_id: threadId,
        }), runAbort?.signal, assertDecisionOwner), runAbort?.signal);
      } else {
        assertDecisionOwner();
        await turnTimingLifecycle.executeGraph(() => {
          assertDecisionOwner();
          onGraphStart?.();
          return graph.execute(state, startNode);
        }, runAbort?.signal);
      }
      assertDecisionOwner();
      const quotaWaitState = (state.metadata as any).quotaWait as { providerId?: unknown; accountRef?: unknown } | undefined;
      if (quotaWaitState && !heartbeat && !(state.metadata as any).isSubAgent && !parkedIdentity
          && typeof quotaWaitState.providerId === 'string') {
        // The first run discovers the limit by failing; preserve its original
        // chat input too, so it can be replayed after the shared wait clears.
        await this.quotaWaitChatQueue?.enqueue({
          providerId: quotaWaitState.providerId,
          ...(typeof quotaWaitState.accountRef === 'string' ? { accountRef: quotaWaitState.accountRef } : {}),
          channel: channelId, threadId, agentId,
        });
      }
      const guardCompletion: ChatRunCompletionDecision = this.getChatRunLoopGuard().completeRun({
        threadId,
        metadata: state.metadata as any,
        messages: state.messages,
        ticket: guardStart.ticket,
        outputCount: outputCounter.read(),
        turnDone: state.metadata.cycleComplete === true,
      });
      if (guardCompletion.stopNoticeRequired) await this.postChatRunGuardStopNotice(channelId, threadId, state, guardCompletion);
      await awaitSteerAcknowledgements(state as any);
      // A completion steer still pending at the graph boundary was not seen;
      // leave it for the existing post-run continuation. All other entries
      // are committed only after this successful graph consumed the input.
      const pendingCompletionIds = new Set((state.messages as any[]).flatMap(message =>
        message?.metadata?.steerPending === true && Array.isArray(message?.metadata?.completionEntries)
          ? message.metadata.completionEntries.map((entry: PendingCompletion) => CompletionKey.of(entry))
          : []));
      for (const entry of decisionTurn ? [] : this.claimedCompletionEntries(state, metadata)) {
        if (!completionConsumption.hasPending(entry)) continue;
        if (pendingCompletionIds.has(CompletionKey.of(entry))) continue;
        if (CompletionKey.isTaskCompletion(entry)) await agentJobProvider.service.markTaskCompletionFirstDelivered(entry.jobId, entry.taskIndex, Date.now());
        await agentJobProvider.completionAcknowledgements.acknowledge(entry);
        completionConsumption.confirmConsumed([entry]);
        onCompletionWakeAcknowledged?.([entry]);
      }
      for (const message of state.messages as any[]) {
        if (!decisionTurn && message?.metadata?.source === 'sub_agent_completion' && !message.metadata.steerPending) delete message.metadata.completionEntries;
      }
      if (decisionTurn) {
        const { decisionService } = await import('./DecisionService');
        await decisionService.finishAnswers(answerInputs, threadId, true);
      }
      turnConsumedInput = true;
      completionConsumption.confirmSeen();
    } catch (err: any) {
      const quotaPolicy = state && !runAbort?.signal.aborted && err?.name !== 'AbortError'
        ? this.ensureQuotaWaitPolicy()
        : undefined;
      const quotaWait = quotaPolicy?.hasActiveWaitRefusal(err)
        ? await quotaPolicy.recordRefusal(state!, err)
        : undefined;
      if (quotaWait && quotaPolicy && state) {
        turnOutcome = 'ok';
        turnTimingLifecycle?.setOutcome('ok');
        await this.parkQuotaWaitTurn({
          state, channelId, threadId, agentId, quotaWait, policy: quotaPolicy,
          parkedIdentity, heartbeat, turnCompletions, completionConsumption,
          emitGraphComplete: true,
        });
        if (decisionTurn) {
          const { decisionService } = await import('./DecisionService');
          await decisionService.finishAnswers(answerInputs, threadId, true);
        }
        parkedForQuotaWait = true;
        turnConsumedInput = true;
      } else if (err?.name === 'AbortError') {
        turnOutcome = 'aborted';
        turnTimingLifecycle?.setOutcome(turnOutcome);
        if (isCurrentRun()) {
          const reason = runAbort?.explicitlyStopped ? 'stopped' : 'interrupted';
          if (state) {
            state.metadata.cycleComplete = true;
            state.metadata.waitingForUser = false;
            state.metadata.graphAbort = reason;
          }
          this.emitMessage(channelId, 'transfer_data', {
            role: 'system', content: 'graph_execution_aborted', stopReason: reason, thread_id: threadId,
          });
        }
      } else {
        turnOutcome = 'error';
        turnTimingLifecycle?.setOutcome(turnOutcome);
        console.error(`[BackendGraphWS] Agent execution FAILED on ${ channelId }:`, err);
        // The turn is over even though it failed. Keep the graph's lifecycle
        // state accurate independently of execution ownership.
        if (state && isCurrentRun()) {
          state.metadata.cycleComplete = true;
          state.metadata.waitingForUser = true;
        }
        // Launch errors are already written for the user; the detail is in the log.
        const content = err?.name === 'AgentLaunchError'
          ? (err.retryable ? `${ err.message }. Please try again in a minute.` : err.message)
          : `Agent error: ${ err.message || String(err) }`;
        firstRunTrace('chat', 'chat error surfaced', {
          shown: content,
          ...new ChatErrorDiagnostics().describe(err, {
            channelId, threadId, agentId, state, wakeTurnJobId: wakeTurnToRepark?.jobId, wakeTurnTaskIdx: wakeTurnToRepark?.taskIndex,
          }),
        });
        this.emitMessage(channelId, 'assistant_message', {
          content,
          role:      'assistant',
          thread_id: threadId,
          runEnded:  true,
        });
      }
    } finally {
      try { turnTimingLifecycle?.finish() } catch { /* perf logging must not change turn settlement */ }
      relayAbortBridge?.dispose();
      if (state && isCurrentRun()) delete state.metadata.reportingDecisionFollowUp;
      if (decisionTurn && !turnConsumedInput) {
        try { const { decisionService } = await import('./DecisionService'); await decisionService.finishAnswers(answerInputs, threadId, false) } catch { /* Lease recovery restores the saved answer without replaying it. */ }
      }
      await (async() => {
        if (isCurrentRun()) {
          let released = false;
          try {
            if (state && !loopGuardRejected) await awaitSteerAcknowledgements(state as any);
            if (state && runAbort?.signal.aborted) this.releaseUnconsumedParentInputSteers(state);
            if (!turnConsumedInput) {
              completionConsumption.confirmAnswered(state?.messages ?? []);
              if (!runAbort?.signal.aborted) {
                const handedCompletions = (state?.messages ?? []).flatMap((message: any) =>
                  message?.metadata?.steerPending === true
                    && Array.isArray(message?.metadata?.parentInputWait)
                    && message.metadata.parentInputWait.some((wait: ParentInputWaitRecord) => wait.kind === 'completion')
                    ? message.metadata.completionEntries ?? []
                    : []);
                completionConsumption.handoff(handedCompletions);
              }
              await completionConsumption.releaseOnAbort(async entry => {
                if (runAbort?.signal.aborted) requeueAgentCompletionQuietly(channelId, threadId, entry);
                else requeueAgentCompletionAfterFailure(channelId, threadId, entry);
                await agentJobProvider.completionAcknowledgements.release(entry);
              });
              for (const message of state?.messages ?? []) {
                if (message.metadata?.source === 'sub_agent_completion' && !message.metadata.steerPending) delete message.metadata.completionEntries;
              }
            }
            // Truthful status: a dormant parked job this turn woke is re-parked
            // now unless the turn itself completed/failed/stopped it (parkTask
            // only acts while the job is still 'running', so this is a no-op then).
            // A return_result made during the turn is settled and delivered here
            // instead: no spawn_agent runner is left to hand it to the parent.
            if (wakeTurnToRepark) await agentJobLifecycle.endDormantWakeTurn(wakeTurnToRepark.jobId, wakeTurnToRepark.taskIndex);
          } finally {
            // Settlement can fail, and ordinary turns can be superseded
            // during its awaits. Only release this turn's own bookkeeping.
            if (isCurrentRun()) {
              // Snapshot exactly what this run had consumed before ownership
              // is released. New turns can append to this shared state while
              // saveThreadState below is in flight.
              const pendingTurnIds = new Set(state ? this.consumedPendingUserTurnIds(state) : []);
              if (typeof metadata?.pendingUserTurnId === 'string') pendingTurnIds.add(metadata.pendingUserTurnId);
              pendingTurnIdsAtRunRelease = [...pendingTurnIds];
              this.activeAborts.delete(abortKey);
              chatHeartbeatProvider.scheduler().activity(threadId, false);
              agentJobProvider.workSleepPrevention.chatRunEnded(abortKey);
              if (this.activeCompletionConsumptions?.get(abortKey) === completionConsumption) this.activeCompletionConsumptions?.delete(abortKey);
              // A suspend-time abort can unwind before handleResume reads its context.
              if (turnOutcome !== 'aborted' || runAbort?.explicitlyStopped || !this.suspendedRuns?.has(abortKey)) {
                this.resumeContexts.delete(abortKey);
              }
              releaseChatActivity(`graph:${ abortKey }`);
              inboundWakeHold.release(abortKey);
              released = true;
            }
          }
          if (!released) return;

          // An unconsumed active inbox steer is carried into the explicit
          // continuation below. Flushing its durable row here would launch a
          // second graph on the same thread and duplicate the message.
          const inboxSteerPending = !runAbort?.signal.aborted && (state?.messages ?? []).some((message: any) =>
            message?.metadata?.steerPending === true
              && Array.isArray(message?.metadata?.parentInputWait)
              && message.metadata.parentInputWait.some((wait: ParentInputWaitRecord) => wait.kind === 'agent_inbox'));
          if (!loopGuardRejected && !parkedForQuotaWait && !inboxSteerPending && !runAbort?.explicitlyStopped) {
            const flushing = this.agentInbox?.flush({ channel: channelId, threadId, agentId })
              .catch(err => console.error('[BackendGraphWS] Failed to flush agent inbox:', err));
            // Flush can await a new dispatch for this thread, which itself
            // waits on our heartbeat gate. Let cleanup finish and release it.
            if (!heartbeat) await flushing;
          }

          if (decisionTurn && this.activeAborts.has(abortKey)) return;

          // Keep a durable transcript for tabs that mount after their first run
          // has already started or completed. The renderer can hydrate this
          // snapshot before it begins consuming live events.
          if (state) {
            try {
              await saveThreadState(state);
              threadStateSaved = true;
            } catch (error) {
              console.error(`[BackendGraphWS] Failed to save thread ${ threadId } after dispatch:`, error);
            }
          }

          const pendingTurnRepository = this.pendingChatTurnRepository;
          if (pendingTurnRepository) {
            const ids = pendingTurnIdsAtRunRelease;
            if (runAbort?.explicitlyStopped) {
              await pendingTurnRepository.cancel(channelId, threadId, ids).catch(error =>
                console.warn(`[BackendGraphWS] Could not cancel stopped pending user turns for thread ${ threadId }:`, error?.name));
              await this.releasePendingChatTurnsStillOwned(channelId, threadId, ids);
            } else if (turnOutcome === 'error' && inputAppended) {
              await pendingTurnRepository.completeConsumed(
                channelId, threadId, ids, this.pendingChatTurnOwnerId, 'failed',
              ).catch(error => console.warn(`[BackendGraphWS] Could not fail pending user turn markers for thread ${ threadId }:`, error?.name));
              await this.releasePendingChatTurnsStillOwned(channelId, threadId, ids);
            } else if (turnOutcome === 'error') {
              const humanSend = metadata?.humanSend as HumanSendDispatch | undefined;
              const liveSend = humanSend && metadata?.pendingChatTurnRecoveryReplay !== true;
              const pendingUserTurnId = typeof metadata?.pendingUserTurnId === 'string'
                ? metadata.pendingUserTurnId
                : humanSend ? `user_${ humanSend.sendId }` : undefined;
              if (liveSend) {
                // The renderer owns the retry for a live send. Keep the marker
                // terminal so its retry (possibly with a new sendId) is the
                // only live dispatch that can answer this text.
                this.markHumanSendFailedBeforeAppend(channelId, threadId, humanSend);
                const failedMarkerIds = pendingUserTurnId ? [pendingUserTurnId] : [];
                if (failedMarkerIds.length) {
                  try {
                    await pendingTurnRepository.completeConsumed(
                      channelId, threadId, failedMarkerIds, this.pendingChatTurnOwnerId, 'failed',
                    );
                  } catch (error: any) {
                    this.schedulePendingChatTurnRecoveryRetry();
                    console.warn(`[BackendGraphWS] Could not fail pre-append pending user turn for thread ${ threadId }:`, error?.name ?? 'unknown error');
                  }
                }
                const otherIds = ids.filter(id => !failedMarkerIds.includes(id));
                if (otherIds.length) await this.releasePendingChatTurnsStillOwned(channelId, threadId, otherIds);
              } else {
                // A recovery replay has no renderer row to own a fresh retry.
                await this.releasePendingChatTurnsStillOwned(channelId, threadId, ids);
              }
            } else if (turnOutcome === 'ok' && threadStateSaved && (turnConsumedInput || loopGuardRejected)) {
              // A saved quota-wait state has a single resume owner (the quota
              // queue); loop-guard drops are terminal even when they removed
              // the marker from the transcript before this checkpoint.
              await pendingTurnRepository.completeConsumed(
                channelId, threadId, ids, this.pendingChatTurnOwnerId,
              ).catch(error => console.warn(`[BackendGraphWS] Could not commit pending user turn markers for thread ${ threadId }:`, error?.name));
              await this.releasePendingChatTurnsStillOwned(channelId, threadId, ids);
            } else if (turnOutcome === 'aborted' && !agentExecutionReadiness.draining && !runAbort?.explicitlyStopped) {
              await this.releasePendingChatTurnsStillOwned(channelId, threadId, ids);
            }
          }

          if (!loopGuardRejected) this.appendQueuedHeartbeats(heartbeatGate, state);

          if (decisionTurn && this.activeAborts.has(abortKey)) return;

          // A steer that landed after the agent's last look at the transcript
          // would otherwise sit unread in an idle thread. Run it as a new turn.
          // Skipped when the run was stopped by the user — stop means stop.
          let leftovers = !loopGuardRejected && !parkedForQuotaWait && state && !runAbort?.signal.aborted ? takePendingSteers(state as any) : [];
          let completions = !loopGuardRejected && !parkedForQuotaWait && !runAbort?.signal.aborted ? takeAgentCompletions(channelId, threadId) : [];
          ({ leftovers, completions } = await this.filterConsumedFollowUpInputs(leftovers, completions));
          if (leftovers.length || completions.length) {
            const completionSteers = leftovers.filter(message => DeferredStallInput.read(message)
              || (message.metadata?.source === 'sub_agent_completion' && Array.isArray(message.metadata.completionEntries)));
            const leftoverCompletionEntries: PendingCompletion[] = completionSteers.flatMap(message =>
              DeferredStallInput.read(message)?.entries ?? message.metadata?.completionEntries ?? []);
            const allCompletions = [...new Map([...leftoverCompletionEntries, ...completions].map(entry => [CompletionKey.of(entry), entry])).values()];
            const parentInputWait = leftovers.flatMap((message: any) => Array.isArray(message.metadata?.parentInputWait) ? message.metadata.parentInputWait : []);
            const jobMessageIds = parentInputWait.filter((wait: ParentInputWaitRecord) => wait.kind === 'orchestrator').map((wait: ParentInputWaitRecord) => wait.inputId);
            const inboxMessageIds = parentInputWait.filter((wait: ParentInputWaitRecord) => wait.kind === 'agent_inbox').map((wait: ParentInputWaitRecord) => wait.inputId);
            // Completion text is rebuilt at handoff so an expired advisory cannot slip through as plain text.
            const userLeftovers = leftovers.filter(message => !completionSteers.includes(message));
            const text = userLeftovers.map(steerText).filter(Boolean).join('\n\n');
            const images = leftovers.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((b: any) => b?.type === 'image') : []);
            const fileReferences = leftovers.flatMap((message:any) => Array.isArray(message.metadata?.fileReferences) ? message.metadata.fileReferences : []);
            const continuationSendIds = [...new Set(userLeftovers.flatMap((message: any) => {
              if (Array.isArray(message.metadata?.humanSendIds)) return message.metadata.humanSendIds.filter((id: unknown): id is string => typeof id === 'string');
              return typeof message.metadata?.humanSendId === 'string' ? [message.metadata.humanSendId] : [];
            }))].filter(id => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)).slice(0, 101);
            const enqueuedAtTimes = userLeftovers.map((message: any) => message.metadata?.humanSendEnqueuedAtMs)
              .filter((value: unknown): value is number => typeof value === 'number' && Number.isFinite(value));
            const continuationSend: HumanSendDispatch | undefined = continuationSendIds.length ? {
              sendId: continuationSendIds[0],
              ...(continuationSendIds.length > 1 ? { coalescedSendIds: continuationSendIds.slice(1) } : {}),
              route: 'new_turn',
              path: 'sent_fresh',
              enqueuedAtMs: enqueuedAtTimes.length ? Math.min(...enqueuedAtTimes) : Date.now(),
            } : undefined;
            console.log(`[BackendGraphWS] ${ leftovers.length } steer(s) arrived as thread ${ threadId } finished — running them as a follow-up turn`);
            const continuationInputSource = continuationSend ? inputSource || 'keyboard' : 'system';
            this.dispatchToAgent(channelId, triggerType, text || (allCompletions.length ? '' : '(attached)'), threadId, scopedWorkflowId, overrideAgentId, continuationInputSource, {
              source: allCompletions.length ? 'sub_agent_completion' : 'turn_continuation',
              inputSource: continuationInputSource,
              ...(images.length || fileReferences.length ? { attachments: images, fileReferences } : {}),
              ...(continuationSend ? { humanSend: continuationSend } : {}),
              ...(allCompletions.length ? { completionEntries: allCompletions, renderCompletionEntries: true } : {}),
              ...(parentInputWait.length ? { parentInputWait } : {}),
              ...(parentInputWait.length ? { parentInputWaitBoundary: 'followup' } : {}),
              ...(jobMessageIds.length ? { jobMessageIds, jobMessageThreadId: threadId } : {}),
              ...(inboxMessageIds.length ? { inboxMessageIds } : {}),
            })
              .then(status => {
                if (status === 'accepted' && continuationSend) this.markHumanSendDeliveredLive(channelId, threadId, continuationSend);
              })
              .catch(err => console.error('[BackendGraphWS] Failed to dispatch follow-up steer:', err));
          } else if (!runAbort?.signal.aborted && !parkedForQuotaWait && (turnConsumedInput || metadata?.source !== 'orchestrator_job_message')) {
          // An orchestrator message that arrived while this thread was busy
          // (wakeParkedAgent or dispatchToAgent's own busy-guard declined to
          // dispatch for it) is not a steer and would otherwise be stranded
          // once this run ends with activeAborts clear. Redeliver anything
          // still pending now that the thread is idle again. A failed delivery
          // keeps its messages pending without immediately retrying itself.
            const pendingJobMessages = await AgentJobMessagingModel.pendingMessagesForThread(threadId).catch(err => {
              console.warn('[BackendGraphWS] Failed to check for stranded orchestrator messages:', (err as Error).message);
              return [];
            });
            const consumedJobMessageIds = [...await this.getConsumedInputRegistry().findConsumed(pendingJobMessages.map(entry => entry.id))];
            if (consumedJobMessageIds.length) {
              await this.parentInputWaitRecorder.acknowledgeConsumed(consumedJobMessageIds, () =>
                AgentJobMessagingModel.markMessagesDelivered(consumedJobMessageIds, threadId));
            }
            const consumedJobMessageIdSet = new Set(consumedJobMessageIds);
            const deliverableJobMessages = pendingJobMessages.filter(entry => !consumedJobMessageIdSet.has(entry.id));
            if (deliverableJobMessages.length) {
              const text = deliverableJobMessages.map(entry => entry.message).join('\n\n');
              console.log(`[BackendGraphWS] ${ deliverableJobMessages.length } orchestrator message(s) arrived while thread ${ threadId } was busy — running them as a follow-up turn`);
              this.dispatchToAgent(channelId, triggerType, `[Message from orchestrator]\n${ text }`, threadId, scopedWorkflowId, overrideAgentId, 'system', {
                source: 'orchestrator_job_message', inputSource: 'system', jobMessageIds: deliverableJobMessages.map(entry => entry.id), jobMessageThreadId: threadId,
              })
                .catch(err => console.error('[BackendGraphWS] Failed to dispatch follow-up orchestrator message:', err));
            }
          }
        }
      })();
    }
    return turnConsumedInput ? 'accepted' : 'failed';
  }

  // ------------------------------------------------------------------
  // Shared helpers
  // ------------------------------------------------------------------

  private isHumanRunInput(metadata: Record<string, any> | undefined, decisionTurn: boolean, inputSource?: string): boolean {
    if (decisionTurn || metadata?.humanSend || metadata?.source === 'slack' || metadata?.remoteA2a?.authorKind === 'human') return true;
    const metaInputSource = typeof metadata?.inputSource === 'string' ? metadata.inputSource.trim().toLowerCase() : '';
    const directInputSource = typeof inputSource === 'string' ? inputSource.trim().toLowerCase() : '';
    if (metadata?.source === 'system_resume' || metaInputSource === 'system' || directInputSource === 'system') return false;
    const resolvedInputSource = metaInputSource || directInputSource;
    return ['keyboard', 'voice', 'microphone', 'secretary-chat', 'secretary-wake'].includes(resolvedInputSource);
  }

  private isPeerAgentInboxInput(metadata: Record<string, any> | undefined): boolean {
    const kinds = metadata?.inboxMessageKinds;
    return metadata?.source === 'agent_inbox'
      && Array.isArray(kinds)
      && kinds.length > 0
      && kinds.every((kind: unknown) => kind === 'peer');
  }

  private isPeerExchangeRun(messages: readonly any[], dispatchInputIds: ReadonlySet<string>): boolean {
    const runInputs = messages.filter(message => message?.metadata?.steerPending === true
      || (typeof message?.id === 'string' && dispatchInputIds.has(message.id)));
    return runInputs.length > 0 && runInputs.every(message => this.isPeerAgentInboxInput(message?.metadata));
  }

  private async postChatRunGuardStopNotice(
    channelId: string,
    threadId: string,
    state: AgentGraphState,
    decision: ChatRunStartDecision | ChatRunCompletionDecision,
  ): Promise<void> {
    if (!decision.stopNoticeRequired) return;
    const guardState = state.metadata.chatRunLoopGuard;
    const reason = decision.stopReason ?? guardState?.stopReason ?? 'repeated-empty-runs';
    const stopGeneration = decision.stopGeneration ?? guardState?.stopGeneration ?? 0;
    const alreadyInTranscript = state.messages.some(message =>
      message.metadata?.source === ChatRunLoopGuard.NOTICE_SOURCE
        && message.metadata.stopGeneration === stopGeneration);

    if (!alreadyInTranscript) {
      const id = nextMessageId();
      const timestamp = Date.now();
      const content = `Sulla stopped this chat after repeated empty runs (${ reason }). Send a message to resume.`;
      state.messages.push({
        id,
        role: 'assistant',
        content,
        timestamp,
        metadata: { source: ChatRunLoopGuard.NOTICE_SOURCE, stopReason: reason, stopGeneration },
      });
      this.emitMessage(channelId, 'assistant_message', {
        id,
        content,
        role: 'assistant',
        kind: 'sulla',
        timestamp,
        thread_id: threadId,
        runEnded: true,
      });
    }

    this.getChatRunLoopGuard().markStopNoticePosted(threadId, state.metadata as any, state.messages.length);
    try {
      await saveThreadState(state);
    } catch (error) {
      console.error(`[BackendGraphWS] Failed to persist run-loop stop notice for ${ threadId }:`, error);
    }
  }

  private emitMessage(channelId: string, type: string, data: unknown): void {
    this.wsService.send(channelId, { type, data, timestamp: Date.now() });
  }

  private async registerAgent(channelId: string, name: string, description: string): Promise<void> {
    const { getActiveAgentsRegistry } = await import('./ActiveAgentsRegistry');
    const registry = getActiveAgentsRegistry();
    await registry.register({
      agentId:      channelId,
      name,
      role:         description,
      channel:      channelId,
      type:         channelId === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'agent',
      status:       'running',
      startedAt:    Date.now(),
      lastActiveAt: Date.now(),
      description,
    });
  }

  /** Remove registrations written by built-in agents retired in newer releases. */
  private async deregisterAgent(agentId: string): Promise<void> {
    const { getActiveAgentsRegistry } = await import('./ActiveAgentsRegistry');
    await getActiveAgentsRegistry().deregister(agentId);
  }

  // ------------------------------------------------------------------
  // Calendar handling (unchanged)
  // ------------------------------------------------------------------

  private handleCalendarMessage(msg: WebSocketMessage): void {
    const calendarMsg = msg as CalendarWebSocketMessage;

    if (!calendarMsg || typeof calendarMsg.type !== 'string') {
      console.warn('[BackendGraphWS] Invalid calendar message format:', calendarMsg);
      return;
    }

    const { type, event } = calendarMsg;

    if (type === 'scheduled' && event) {
      try {
        this.schedulerService.scheduleEvent(event);
      } catch (err) {
        console.error('[BackendGraphWS] Failed to schedule calendar event:', err);
      }
    } else if (type === 'cancel' && event?.id) {
      try {
        this.schedulerService.cancelEvent(event.id);
      } catch (err) {
        console.error('[BackendGraphWS] Failed to cancel calendar event:', err);
      }
    } else if (type === 'reschedule' && event) {
      try {
        this.schedulerService.rescheduleEvent(event);
      } catch (err) {
        console.error('[BackendGraphWS] Failed to reschedule calendar event:', err);
      }
    }
  }
}

interface CalendarWebSocketMessage {
  type:      'scheduled' | 'cancel' | 'reschedule';
  event?:    CalendarEventData;
  id:        string;
  timestamp: number;
  channel:   string;
}
