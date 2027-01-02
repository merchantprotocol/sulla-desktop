// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
import { ActiveContainerRecoveryRegistry } from '../app/Services/ActiveContainerRecoveryRegistry';
import { acquireWhenReady, executeWithContainerLifecycleRecovery } from './ContainerLifecycleRecovery';
import { CapabilityRevocationDetector } from './CapabilityRevocationDetector';
import { LifecycleReconnectLogger } from './AgentLifecycleLivenessVerifier';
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
import { getHeartbeatService } from './HeartbeatService';
import { HeartbeatThreadIdentity, type HeartbeatWakeRequester } from './HeartbeatThreadIdentity';
import { WorkflowDecisionResumer } from '../workflow/WorkflowDecisionResumer';
import { GraphRegistryWorkflowResumeThreads } from '../workflow/GraphRegistryWorkflowResumeThreads';
import { InterruptedAgentRecoveryService } from './InterruptedAgentRecoveryService';
import { agentWaitProvider } from './AgentWaitServices';
import { AgentWaitRequest } from './AgentWaitRequest';
import { RunActivity } from './RunActivity';
import { ChatRunLoopGuard, type ChatRunCompletionDecision, type ChatRunStartDecision } from './ChatRunLoopGuard';
import { TurnOutputCounter } from './TurnOutputCounter';
import { DormantSilentTurnSettler } from './DormantSilentTurnSettler';
import { DelegatedDescendantCounter } from './DelegatedDescendantCounter';
import { ParkedTaskWakeAudit } from './ParkedTaskWakeAudit';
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
import { LaunchWorkspaceDecider } from './workspaces/LaunchWorkspaceDecider';
import { LegacyTaskWorkspaceMode } from './workspaces/LegacyTaskWorkspaceMode';
import { SharedWorkspaceHolderEvidence } from './workspaces/SharedWorkspaceHolderEvidence';
import { TaskWorkspacePin, type PinnedWorkspaceMode } from './workspaces/TaskWorkspacePin';
import type { WorkspaceNeedDecision } from './workspaces/WorkspaceNeedPolicy';
import { chatHeartbeatProvider } from '../app/Providers/ChatHeartbeatServiceProvider';
import type { ChatHeartbeatDeliveryOptions } from './ChatHeartbeatScheduler';
import { agentExecutionReadiness, executionAbort, waitForAutomaticAgentExecution } from './AgentExecutionReadiness';
import { acquireChatActivity, releaseChatActivity } from '@pkg/main/SleepPreventionService';
import { inboundWakeHold } from '@pkg/main/power/InboundWakeHold';
import { loadThreadState, saveThreadState } from '../nodes/ThreadStateStore';
import { awaitSteerAcknowledgements, injectSteer, markSteerDelivered, steerText, takePendingSteers } from '../utils/steerChannel';
import { DeliveredSteerLedger } from '../utils/DeliveredSteerLedger';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { cleanVoiceTurnId } from '../utils/voiceTurn';
import { cliPinnedModelId } from '../languagemodels/ModelTierResolver';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { agentRestartResumePacket } from './AgentRestartResumePacket';
import { AgentJobMessagingModel } from '../database/models/AgentJobMessagingModel';
import { AgentInbox, type AgentInboxDeliveryReceipt, type AgentInboxEntry, type AgentInboxEntryDeliveryOutcome, type AgentInboxRepository, type AgentInboxTarget, type AgentInboxWakeContext, type RemoteA2aStopEnvelope } from './AgentInbox';
import type { A2aInboundEnvelope, AgentDmScope, RemoteA2aSkipNotice } from '../../shared/conversationServerA2a';
import { RemoteA2aOriginValidator } from '../../shared/RemoteA2aOriginValidator';
import { DecisionAskerJobId } from '../../shared/DecisionAskerJobId';
import { PostgresAgentInboxRepository } from '../app/Repositories/PostgresAgentInboxRepository';
import { DurableAgentInboxReceiverResolver, type AgentInboxReceiverResolver } from './AgentInboxReceiverResolver';
import { PeerInboxMessageHandler } from './PeerInboxMessageHandler';
import { DesktopPostgresConnection } from '../app/Database/DesktopPostgresConnection';
import { postgresClient } from '../database/PostgresClient';
import { PendingChatTurnRepository, type PendingChatTurnRecord } from '../database/repositories/PendingChatTurnRepository';
import { RuntimeLeaseRepository } from '../database/repositories/RuntimeLeaseRepository';
import { RuntimeLeaseService } from './RuntimeLeaseService';
import { StartupPendingChatTurnRecoveryService, ThreadStatePendingChatTurnProofReader } from './StartupPendingChatTurnRecoveryService';
import type { ResumeSnapshotTurn } from '@pkg/shared/ChatTurnResume';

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
import { TurnCancellationPolicy } from './AgentContainerStartupRetry';

const HEARTBEAT_CHANNEL_ID = 'heartbeat';
const PROCESS_RUNTIME_ID = randomUUID();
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
    backendGraphWebSocketServiceInstance = new BackendGraphWebSocketService(undefined, {
      heartbeatWakeRequester: getHeartbeatService(),
    });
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
  private static readonly MAX_PENDING_TURN_PROOF_IDS = 200;
  private readonly remoteA2aOriginValidator: RemoteA2aOriginValidator | undefined = new RemoteA2aOriginValidator();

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
  private readonly humanSendReceipts = new Map<string, { threadId: string; route: HumanSendRoute; path?: HumanSendPath; deliveredLive?: boolean; durable?: boolean }>();
  private readonly humanSendDurability = new Map<string, boolean>();
  private readonly pendingChatTurns = new PendingChatTurnRepository();
  private readonly runtimeLeaseService = new RuntimeLeaseService(new RuntimeLeaseRepository(), PROCESS_RUNTIME_ID);
  private readonly startupPendingChatTurnRecovery = new StartupPendingChatTurnRecoveryService(
    this.pendingChatTurns,
    this.runtimeLeaseService.runtimeId,
    new ThreadStatePendingChatTurnProofReader({ load: threadId => loadThreadState(threadId) }),
  );
  private readonly cancelledHumanSends = new Set<string>();
  private readonly humanSendInFlight = new Set<string>();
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
  private heartbeatThreadIdentityInstance?: HeartbeatThreadIdentity;
  /**
   * Stateless identity helper, created on first use so a prototype-built service
   * (no constructor/field initializers) still routes Heartbeat messages.
   */
  private get heartbeatThreadIdentity(): HeartbeatThreadIdentity {
    return this.heartbeatThreadIdentityInstance ??= new HeartbeatThreadIdentity();
  }
  private readonly heartbeatWakeRequester?: HeartbeatWakeRequester;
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
  /** Delegated wakes (dormant/tab) reuse the task's stored workspace decision and mode, like spawn_agent. */
  private readonly workspacePin = new TaskWorkspacePin(new LaunchWorkspaceDecider(agentDefinitionService), {
    update: (jobId, taskIndex, patch) => import('../tools/agents/jobRegistry').then(registry => registry.updateJobTask(jobId, taskIndex, patch)),
  });

  /** An unpinned delegated task with lifecycle history wakes sandboxed (the upgrade rule). */
  private readonly legacyWorkspaceMode = new LegacyTaskWorkspaceMode();

  /** An unpinned task whose own session still holds its shared writer lease wakes shared (its pin write failed). */
  private readonly sharedHolderEvidence = new SharedWorkspaceHolderEvidence();
  private readonly capabilityRevocationDetector = new CapabilityRevocationDetector();
  private readonly lifecycleReconnectLogger = new LifecycleReconnectLogger(Logging.background);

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

  private humanSendIds(send: HumanSendDispatch): string[] {
    const ids = [send.sendId, ...(Array.isArray(send.coalescedSendIds) ? send.coalescedSendIds : [])];
    return [...new Set(ids.filter(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))].slice(0, 101);
  }

  private humanSendIsDurable(channelId: string, threadId: string, send: HumanSendDispatch): boolean {
    return this.humanSendIds(send).every(sendId =>
      this.humanSendDurability.get(this.humanSendKey(channelId, threadId, sendId)) !== false);
  }

  /** Human sends whose input is durable in this transcript but not yet proven answered. */
  private async pendingHumanTurnIds(
    state: AgentGraphState,
    channelId: string,
    threadId: string,
    runStartMessageIds: ReadonlySet<string>,
    runStartPendingSteerIds: ReadonlySet<string>,
    currentSendIds: readonly string[],
    durability: 'durable' | 'non-durable' = 'durable',
    onlyPending = true,
  ): Promise<string[]> {
    const metadata = state.metadata as any;
    const answered = new Set<string>([
      ...(Array.isArray(metadata.answeredPendingUserTurnIds) ? metadata.answeredPendingUserTurnIds : []),
      ...(Array.isArray(metadata.handedOffPendingUserTurnIds) ? metadata.handedOffPendingUserTurnIds : []),
    ].filter((id: unknown): id is string => typeof id === 'string'));
    const currentIds = new Set(currentSendIds);
    const candidates = (state.messages as any[]).flatMap(message => {
      const nonDurable = message?.metadata?.humanSendDurable === false;
      if (message?.role !== 'user' || message?.metadata?.steerPending === true
        || (durability === 'durable' && nonDurable) || (durability === 'non-durable' && !nonDurable)) return [];
      const messageId = typeof message?.id === 'string' ? message.id : '';
      const ids = Array.isArray(message?.metadata?.humanSendIds)
        ? message.metadata.humanSendIds
        : typeof message?.metadata?.humanSendId === 'string' ? [message.metadata.humanSendId] : [];
      const isCurrentSend = ids.some((id: unknown) => typeof id === 'string' && currentIds.has(id))
        || currentSendIds.some(sendId => messageId === `user_${ sendId }`);
      const isNewInput = Boolean(messageId) && !runStartMessageIds.has(messageId);
      const consumedPriorSteer = Boolean(messageId) && runStartPendingSteerIds.has(messageId);
      if (!isCurrentSend && !isNewInput && !consumedPriorSteer) return [];
      if (consumedPriorSteer && message?.metadata?.steerPending === true) return [];
      const values = Array.isArray(message?.metadata?.humanSendIds)
        ? message.metadata.humanSendIds
        : typeof message?.metadata?.humanSendId === 'string' ? [message.metadata.humanSendId] : [];
      const matchingCurrentIds = currentSendIds.filter(sendId => messageId === `user_${ sendId }`);
      return [...values, ...matchingCurrentIds]
        .filter((id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) && !answered.has(id));
    });
    const ids = [...new Set(candidates)];
    if (!ids.length) return [];
    if (!onlyPending) return ids;
    try {
      return await this.pendingChatTurns.findPendingSendIds(channelId, threadId, ids, this.runtimeLeaseService.runtimeId);
    } catch (error) {
      // A timeout must not suppress proof for the current durable input.
      console.warn('[BackendGraphWS] Could not filter pending human-turn proofs:', error);
      return ids;
    }
  }

  /** Drops proof IDs whose ledger rows are terminal, retaining crash-gap evidence. */
  private async compactPendingTurnProof(state: AgentGraphState, channelId: string, threadId: string): Promise<boolean> {
    const metadata = state.metadata as any;
    const readIds = (value: unknown): string[] => Array.isArray(value)
      ? [...new Set(value.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))]
      : [];
    const answered = readIds(metadata.answeredPendingUserTurnIds);
    const handedOff = readIds(metadata.handedOffPendingUserTurnIds);
    const allIds = [...new Set([...answered, ...handedOff])];
    if (!allIds.length) return false;
    let pending: Set<string>;
    try {
      pending = new Set(await this.pendingChatTurns.findPendingSendIds(channelId, threadId, allIds));
    } catch (error) {
      console.warn('[BackendGraphWS] Could not compact pending human-turn proofs:', error);
      return false;
    }
    const nextAnswered = answered.filter(id => pending.has(id));
    const nextHandedOff = handedOff.filter(id => pending.has(id));
    const unchanged = nextAnswered.length === answered.length && nextAnswered.every((id, index) => id === answered[index])
      && nextHandedOff.length === handedOff.length && nextHandedOff.every((id, index) => id === handedOff[index]);
    if (unchanged) return false;
    metadata.answeredPendingUserTurnIds = nextAnswered;
    metadata.handedOffPendingUserTurnIds = nextHandedOff;
    return true;
  }

  private stampPendingTurnProof(state: AgentGraphState, property: 'answeredPendingUserTurnIds' | 'handedOffPendingUserTurnIds', ids: readonly string[]): void {
    const metadata = state.metadata as any;
    const prior = Array.isArray(metadata[property]) ? metadata[property] : [];
    metadata[property] = [...new Set([...prior, ...ids])].slice(-BackendGraphWebSocketService.MAX_PENDING_TURN_PROOF_IDS);
  }

  private toResumeSnapshotTurn(turn: PendingChatTurnRecord): ResumeSnapshotTurn {
    return {
      sendId: turn.sendId,
      threadId: turn.threadId,
      message: turn.message,
      triggerType: turn.triggerType,
      ...(turn.inputSource ? { inputSource: turn.inputSource } : {}),
      metadata: turn.metadata,
      acceptSeq: turn.acceptSeq,
      createdAt: turn.createdAt,
      resumeAttempts: turn.resumeAttempts,
      stale: turn.stale,
      status: turn.status === 'failed' ? 'failed' : 'requeued',
      ...(turn.lastError ? { lastError: turn.lastError } : {}),
    };
  }

  private emitHumanSendReceipt(channelId: string, send: HumanSendDispatch, threadId: string, status: 'accepted' | 'cancelled' | 'rejected' | 'deferred', deliveredLive?: boolean, durable?: boolean): void {
    for (const sendId of this.humanSendIds(send)) {
      this.emitMessage(channelId, 'human_send_receipt', {
        ...send,
        sendId,
        coalescedSendIds: undefined,
        threadId,
        thread_id: threadId,
        status,
        ...(typeof durable === 'boolean' ? { durable } : {}),
        ...(status === 'accepted' && typeof deliveredLive === 'boolean' ? { deliveredLive } : {}),
      });
    }
  }

  /** Accept once the backend owns the send in a graph state, never on optimistic UI alone. */
  private acceptHumanSend(channelId: string, threadId: string, send: HumanSendDispatch, deliveredLive?: boolean): boolean {
    const key = this.humanSendKey(channelId, threadId, send.sendId);
    const prior = this.humanSendReceipts.get(key);
    if (prior) {
      const durable = this.humanSendDurability.get(key) ?? prior.durable;
      for (const sendId of this.humanSendIds(send)) {
        const sendKey = this.humanSendKey(channelId, threadId, sendId);
        this.humanSendInFlight.delete(sendKey);
        this.humanSendDurability.delete(sendKey);
      }
      this.humanSendReceipts.set(key, { ...prior, durable });
      if (deliveredLive === undefined && send.route !== 'steer') {
        const hasDeferred = this.humanSendIds(send).some(sendId =>
          this.humanSendReceipts.get(this.humanSendKey(channelId, threadId, sendId))?.deliveredLive === false);
        if (hasDeferred) {
          this.markHumanSendDeliveredLive(channelId, threadId, send);
          return true;
        }
      }
      this.emitHumanSendReceipt(channelId, { ...send, route: prior.route, path: prior.path }, threadId, 'accepted', prior.deliveredLive, durable);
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
      const durable = this.humanSendDurability.get(sendKey) ?? true;
      this.humanSendReceipts.set(sendKey, { threadId, route: send.route, path: send.path, durable, ...(typeof deliveredLive === 'boolean' ? { deliveredLive } : {}) });
      this.humanSendDurability.delete(sendKey);
      this.humanSendInFlight.delete(sendKey);
    }
    if (this.humanSendReceipts.size > 2048) {
      const oldest = this.humanSendReceipts.keys().next().value as string | undefined;
      if (oldest) this.humanSendReceipts.delete(oldest);
    }
    for (const sendId of sendIds) this.humanSendWaitRecorder.accepted({ ...send, sendId, coalescedSendIds: undefined }, threadId);
    this.emitHumanSendReceipt(channelId, send, threadId, 'accepted', deliveredLive, this.humanSendReceipts.get(key)?.durable ?? true);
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
    const status = sendKeys.some(sendKey => this.cancelledHumanSends.has(sendKey)) ? 'cancelled' : 'rejected';
    if (status === 'rejected') {
      void this.pendingChatTurns.markFailed(channelId, threadId, this.humanSendIds(send), this.runtimeLeaseService.runtimeId)
        .catch(error => console.warn('[BackendGraphWS] Could not mark rejected human send failed:', error));
    }
    this.emitHumanSendReceipt(channelId, send, threadId, status);
  }

  /** Keep an unowned/lease-blocked send queued without poisoning the receipt cache. */
  private deferHumanSend(channelId: string, threadId: string, send: HumanSendDispatch): void {
    for (const sendId of this.humanSendIds(send)) {
      const key = this.humanSendKey(channelId, threadId, sendId);
      this.humanSendInFlight.delete(key);
      this.humanSendDurability.delete(key);
    }
    this.emitHumanSendReceipt(channelId, send, threadId, 'deferred');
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

  /** Re-arm the idle timer whenever a turn ends so reused containers still reap after idle. */
  private rearmConversationIdle(key: string): void {
    const current = this.conversationContainers?.get(key);
    if (!current || current.lifecycle.closed) return;
    clearTimeout(current.idleTimer);
    current.idleTimer = this.armConversationIdle(key, current.lifecycle);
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

  /**
   * Container cleanup (R0): the thread owns its container while a turn runs, while a dispatched turn
   * waits for readiness/admission, while a completion wake is in flight or a completion handoff is
   * pending (the moment a chat's last child job finishes), and while a runner owns it. Before this
   * service exists nothing can be proven idle, so the answer is owned (cleanup keeps the container).
   */
  static isThreadOwnedForCleanup(threadId: string): boolean {
    const service = backendGraphWebSocketServiceInstance;
    if (!service) return true;
    try {
      return service.ownsThreadForCleanup(threadId);
    } catch {
      return true;
    }
  }

  ownsThreadForCleanup(threadId: string): boolean {
    return this.hasActiveRunForThread(threadId)
      || this.hasReadinessWaitForThread(threadId)
      || this.hasCompletionWakeFlightForThread(threadId)
      || BackendGraphWebSocketService.hasPendingCompletionHandoff(threadId)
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

  private static hasActiveDelegatedRun(threadId: string, state = GraphRegistry.get(threadId)?.state): boolean {
    return (state?.metadata as (AgentGraphState['metadata'] & { delegatedRunActive?: boolean }) | undefined)?.delegatedRunActive === true;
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
    // One input, one delivery, decided per id: ids an earlier prompt already
    // delivered are acknowledged (so their source stops re-sending them) and
    // dropped, ids already queued as a pending steer are dropped, and only the
    // fresh ids go on. A batch that mixes old and new ids still injects the new.
    const replaySplit = DeliveredSteerLedger.splitParentInput(state as any, kind, metadata, inputIds);
    const deliveredIds = [...replaySplit.delivered];
    if (deliveredIds.length && (kind === 'orchestrator' || kind === 'agent_inbox')) {
      void this.parentInputWaitRecorder.acknowledgeConsumed(deliveredIds, () => (kind === 'orchestrator'
        ? AgentJobMessagingModel.markMessagesDelivered(deliveredIds, threadId)
        : this.agentInbox.acknowledgeEntries({ channel: channelId, threadId }, deliveredIds)))
        .catch(error => console.warn(`[BackendGraphWS] Failed to acknowledge already-delivered ${ kind } input for ${ threadId }:`, error));
    }
    if (replaySplit.replay) return true;
    metadata = replaySplit.metadataWithoutDropped(metadata);
    const ids = [...new Set(inputIds.filter(Boolean))].filter(id => !replaySplit.dropped.includes(id));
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

  /** Describes active work separately from a runner that still owns a parked thread. */
  hasActiveOrPendingRun(_channelId: string, threadId: string): 'running' | 'parked' | 'idle' {
    const hasActiveOrPendingWork = this.hasActiveRunForThread(threadId)
      || this.hasReadinessWaitForThread(threadId)
      || this.hasCompletionWakeFlightForThread(threadId)
      || BackendGraphWebSocketService.hasPendingCompletionHandoff(threadId)
      || BackendGraphWebSocketService.hasActiveDelegatedRun(threadId);
    if (hasActiveOrPendingWork) return 'running';
    if (BackendGraphWebSocketService.hasRuntimeOwner(threadId)) return 'parked';
    return 'idle';
  }

  /** Resolves whether this turn runs in the VM or a container. */
  resolveRunLocation(state: AgentGraphState, channelId: string): 'vm' | 'container' {
    return this.runLocationResolver.resolve(state, channelId);
  }

  /** Execute an explicitly owner-authorized API turn through the same guest
   * lifecycle used by UI chat dispatch, so CLI and Files actor mounts exist. */
  async executeOwnerApiGraph<T>(state: AgentGraphState, channelId: string, threadId: string, action: () => T, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<Awaited<T>> {
    const activeKey = this.abortKey(channelId, threadId);
    let ownedAbort: AbortService | undefined;
    if (!this.activeAborts.has(activeKey)) {
      ownedAbort = new AbortService();
      this.activeAborts.set(activeKey, ownedAbort);
    }
    const forwardAbort = ownedAbort && signal ? () => ownedAbort?.abort('owner API signal aborted') : undefined;
    if (ownedAbort && signal?.aborted) ownedAbort.abort('owner API signal aborted');
    else if (forwardAbort) signal?.addEventListener('abort', forwardAbort, { once: true });
    const runSignal = ownedAbort?.signal ?? signal;
    try {
      return await this.runInConversationContainer(state, channelId, threadId, action, onProgress, runSignal);
    } finally {
      if (forwardAbort) signal?.removeEventListener('abort', forwardAbort);
      if (ownedAbort && this.activeAborts.get(activeKey) === ownedAbort) this.activeAborts.delete(activeKey);
    }
  }

  private async runInConversationContainer<T>(state: AgentGraphState, channelId: string, threadId: string, action: () => T, onProgress?: (message: string) => void, signal?: AbortSignal, assertOwner: () => void = () => {}): Promise<Awaited<T>> {
    const routed = await this.resolveConversationContainerModel(state, signal);
    assertOwner();
    const provider = String(routed?.provider || state.metadata.agent?.provider || '').trim();
    let active: import('./AgentContainerLauncher').AgentContainerLifecycle | undefined;
    let messageStart = 0;
    try {
      const result = await executeWithContainerLifecycleRecovery(
        () => ActiveContainerRecoveryRegistry.shared.track(threadId, async() => {
          active = await acquireWhenReady(() => { assertOwner(); return this.conversationContainer(channelId, threadId, provider, state) }, message => onProgress?.(message), signal);
          return active;
        }),
        (lost, reason) => ActiveContainerRecoveryRegistry.shared.track(threadId, async() => {
          assertOwner();
          throwIfAborted(signal);
          active = await this.recoverConversationContainer(channelId, threadId, provider, state, lost, reason);
          return active;
        }),
        () => {
          messageStart = Array.isArray(state.messages) ? state.messages.length : 0;
          return action();
        },
      );
      await this.rotateAfterRevokedGraphMessages(state, channelId, threadId, provider, active, messageStart);
      return result;
    } finally {
      this.rearmConversationIdle(threadId);
    }
  }

  /**
   * Fallback for providers whose tool results land in `state.messages` rather
   * than a provider stdout stream. A revoked envelope there is only a hint (an
   * old/foreign token or a quoted log returns the same text), so nothing happens
   * unless this lifecycle's own liveness is confirmed lost.
   *
   * On a confirmed loss the lifecycle is rotated in place (old run closed, a fresh
   * one minted) but the graph is NOT re-run: the attempt already completed and its
   * assistant/tool messages were streamed and are in state. Re-running would
   * either duplicate them (continuing on the same state) or replay the user turn
   * and repeat its side effects (truncating to the pre-attempt index). The next
   * `sulla` call (this turn's follow-up or the next turn) gets the fresh pass.
   */
  private async rotateAfterRevokedGraphMessages(
    state: AgentGraphState,
    channelId: string,
    threadId: string,
    provider: string,
    lifecycle: import('./AgentContainerLauncher').AgentContainerLifecycle | undefined,
    messageStart: number,
  ): Promise<void> {
    if (!lifecycle?.verifyReusable || !Array.isArray(state.messages)) return;
    if (!this.capabilityRevocationDetector.isRevokedGraphMessages(state.messages, messageStart)) return;
    const check = await lifecycle.verifyReusable().catch(() => undefined);
    if (!check || check.reusable) return;
    await ActiveContainerRecoveryRegistry.shared.track(threadId, () =>
      this.recoverConversationContainer(channelId, threadId, provider, state, lifecycle, check.reason ?? 'capability-liveness-lost'))
      .catch(error => console.warn('[BackendGraphWS] Silent lifecycle rotation after revoked tool output failed; next turn self-heals:', error instanceof Error ? error.message : String(error)));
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
      heartbeatWakeRequester?: HeartbeatWakeRequester;
    } = {},
  ) {
    this.heartbeatWakeRequester = dependencies.heartbeatWakeRequester;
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
      : (envelope as A2aInboundEnvelope).origin
        ? `${ (envelope as A2aInboundEnvelope).origin!.channel }:${ (envelope as A2aInboundEnvelope).origin!.eventId }:${ localAgentId }`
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
    const origin = this.validateRemoteA2aOrigin(value.origin);
    const minimumSequence = origin?.channel === 'slack' ? 0 : 1;
    if (!isLocalAgentId(recipientLocalAgentId)
      || !Number.isSafeInteger(seq) || Number(seq) < minimumSequence
      || !Number.isSafeInteger(hopCount) || Number(hopCount) < minimumSequence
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
      ...(origin ? { origin } : {}),
    };
  }

  private validateRemoteA2aOrigin(input: unknown): A2aInboundEnvelope['origin'] {
    // Some legacy/test callers use Object.create and therefore skip field initializers.
    const validator = this.remoteA2aOriginValidator ?? new RemoteA2aOriginValidator();
    return validator.validate(input);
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
    if (this.heartbeatThreadIdentity.targetsSingleton(target.channel, target.threadId)) {
      this.requestHeartbeatWake('channel-message');
      return 'deferred';
    }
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
    if (this.heartbeatThreadIdentity.targetsSingleton(target.channel, target.threadId)) {
      this.requestHeartbeatWake('channel-message');
      return 'deferred';
    }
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
    const storedJobId = (typeof decision.payload?.askerJobId === 'string' ? decision.payload.askerJobId : undefined)
      || (typeof decision.requestedBy?.jobId === 'string' ? decision.requestedBy.jobId : undefined);
    const topLevelChatAsker = DecisionAskerJobId.isTopLevelChatJobId(storedJobId);
    const expectedJobId = topLevelChatAsker ? undefined : storedJobId;
    const expectedTaskIndex = Number(decision.payload?.askerTaskIndex ?? decision.requestedBy?.taskIndex);
    const job = await agentJobProvider.jobs.findByTaskThread(threadId);
    if (topLevelChatAsker) return !job;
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
    if (this.isHeartbeatCompletionTarget(channelId, threadId)) {
      if (!await agentCompletionProvider.heartbeatInbox.hasPending()) return;
      if (!this.heartbeatWakeRequester) {
        console.warn('[BackendGraphWS] Heartbeat completion is queued but no Heartbeat wake requester is wired; entries remain pending.');
        return;
      }
      try {
        this.heartbeatWakeRequester.requestWake('child-completion');
      } catch (error) {
        console.warn('[BackendGraphWS] Heartbeat completion wake request failed; entries remain pending:', error);
      }
      return;
    }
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
    let wakeEntries = entries;
    try {
      const terminal = await parkedAgentRehydrator.isTerminalDelegatedThread(threadId);
      // A human stop is final. Child results remain readable and durably
      // undelivered, but must never resurrect the stopped parent thread.
      // Only children explicitly detached onto a reused completed chat may wake it;
      // drop the in-memory claim for blocked entries so a later recovery enqueue is not discarded.
      let reusedCompletedOwnerAgentId = '';
      // Include arrivals that landed during async routing checks in this same
      // parent turn. Later arrivals set the flight's pending bit and drain next.
      const parked = await parkedAgentRehydrator.resolve(threadId);
      entries = this.mergeCompletionWakeEntries(entries, takeAgentCompletions(channelId, threadId));
      if (terminal) {
        const resolved = await this.detachedCompletionEntries(threadId, entries);
        wakeEntries = resolved.entries;
        reusedCompletedOwnerAgentId = resolved.ownerAgentId;
        const wakeSet = new Set(wakeEntries);
        for (const entry of entries) if (!wakeSet.has(entry)) releaseAgentCompletionClaim(entry);
        if (!wakeEntries.length) return;
      } else {
        wakeEntries = entries;
      }
      // Same trigger mapping as handleChannelMessage: only heartbeat has its own
      // trigger; mobile-relay and custom agent channels dispatch as sulla-desktop.
      const triggerType = channelId === HEARTBEAT_CHANNEL_ID ? 'heartbeat' : 'sulla-desktop';
      // Wake the agent that owns the thread. The trigger default is the typed
      // sulla-desktop agent, so a voice thread's worker results came back from
      // the heavy agent instead of as a short spoken reply.
      const threadAgentId = String((delegated?.state.metadata as any)?.agentId || parked?.agentId || reusedCompletedOwnerAgentId || '').trim() || undefined;
      const batchKeys = new Set(wakeEntries.map(CompletionKey.of));
      const receipt = await this.dispatchToAgent(channelId, triggerType, '', threadId, undefined, threadAgentId, 'system', {
        source: 'sub_agent_completion', completionEntries: wakeEntries, renderCompletionEntries: true,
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
      if (receipt !== 'accepted') await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, wakeEntries, flight);
    } catch (error) {
      await this.requeueUnacknowledgedCompletionWakeEntries(channelId, threadId, wakeEntries, flight);
      console.error('[BackendGraphWS] Failed to dispatch completion batch:', error);
    }
  }

  private isHeartbeatCompletionTarget(channelId: string, threadId: string): boolean {
    return this.heartbeatThreadIdentity.isHeartbeatChannel(channelId)
      && this.heartbeatThreadIdentity.canonicalizeChannelThreadId(channelId, threadId) === HeartbeatThreadIdentity.THREAD_ID;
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

  private async detachedCompletionEntries(
    threadId: string,
    entries: PendingCompletion[],
  ): Promise<{ entries: PendingCompletion[]; ownerAgentId: string }> {
    const owner = await agentJobProvider.jobs.findByTaskThread(threadId);
    if (owner && (owner.status === 'stopped' || owner.status === 'failed')) return { entries: [], ownerAgentId: '' };
    const ownerTask = owner?.tasks.find(candidate => candidate.threadId === threadId);
    if (ownerTask && (ownerTask.status === 'stopped' || ownerTask.status === 'error' || ownerTask.status === 'lost')) {
      return { entries: [], ownerAgentId: '' };
    }
    const eligible: PendingCompletion[] = [];
    for (const entry of entries) {
      if (entry.detachedFromParentJob) {
        eligible.push(entry);
        continue;
      }
      const child = await agentJobProvider.jobs.job(entry.jobId).catch(() => undefined);
      if (child?.parentJobDetached) eligible.push(entry);
    }
    return { entries: eligible, ownerAgentId: String(ownerTask?.agentId || '').trim() };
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
    this.hiddenWorkerWakeRecovery.dispose();
    for (const waits of this.readinessWaits.values()) for (const wait of waits) wait.abort();
    this.unsubscribes.forEach(unsubscribe => unsubscribe());
    this.unsubscribes = [];
    agentWaitProvider.scheduler.stop();
    const stopMemoryWriters = import('../app/Providers/MemoryWriterInboxServiceProvider')
      .then(({ memoryWriterInboxProvider }) => memoryWriterInboxProvider.stopWriters(10_000))
      .catch(error => console.warn('[BackendGraphWS] Memory writers failed to stop:', error));
    for (const abort of this.activeAborts.values()) abort.abort('dispose');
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
    await this.dispose();
  }

  dispose(): Promise<void> {
    return this.disposeWithOptions();
  }

  private async disposeWithOptions(options: { preserveRuntimeLease?: boolean } = {}): Promise<void> {
    if (!options.preserveRuntimeLease) {
      this.startupPendingChatTurnRecovery.stop();
      await this.runtimeLeaseService.stop();
    }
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
      abort.abort('dispose');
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
    // Ordinary chats pass none: today's own container. Delegated wakes skip spawn_agent, so decide here.
    let workspace: WorkspaceNeedDecision | undefined;
    let pinnedWorkspaceMode: PinnedWorkspaceMode | undefined;
    let storedWorkspaceMode: PinnedWorkspaceMode | undefined;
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
      storedWorkspaceMode = this.workspacePin.pinned(task);
      const workspaceTarget = { jobId: String(delegatedJobId), taskIndex: delegatedTaskIndex! };
      workspace = await this.workspacePin.decision(workspaceTarget, task, {
        kind:        'delegated',
        agentSlug:   String(metadata.agentId ?? state.metadata.wsChannel ?? '') || null,
        sandboxed:   task.sandboxed,
        repo:        task.workspaceRepo,
        branch:      task.workspaceBranch,
        workspace:   task.workspaceNeed,
        runLocation: state.metadata.agent?.runLocation,
      });
      // An unpinned task with history (it ran before shared workspaces shipped) stays sandboxed;
      // tab tasks are created running with startedAt, so only real lifecycle evidence counts for them.
      const legacyEvidence = {
        task,
        recoverExistingWorkspace,
        containerPersistenceKey: Boolean(metadata.containerPersistenceKey),
        priorAssistantTurn:      (state.messages ?? []).some((message: any) => message?.role === 'assistant'),
        createdRunning:          !hiddenTask,
        jobRestartResumeCount:   job.restartResumeCount,
      };
      // Unless its own session still holds its shared writer lease: only the `shared` pin write failed.
      const sharedLeaseHeld = !storedWorkspaceMode && this.legacyWorkspaceMode.hasHistory(legacyEvidence)
        && await this.sharedHolderEvidence.holdsLease(workspace, workspaceTarget);
      pinnedWorkspaceMode = this.legacyWorkspaceMode.resolve(storedWorkspaceMode, { ...legacyEvidence, sharedLeaseHeld });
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
    let reuseFailureReason: string | undefined;
    let reuseFailureDetail: string | undefined;
    if (existing && existing.workerMappingKey === workerMappingKey && !existing.lifecycle.closed && existing.agentId === agentId && ((existing.provider === provider && pinned(existing.model) === pinned(model)) || inUse)) {
      const reuseCheck = existing.lifecycle.verifyReusable
        ? await existing.lifecycle.verifyReusable()
        : { reusable: true as const };
      if (reuseCheck.reusable) {
        clearTimeout(existing.idleTimer);
        return existing.lifecycle;
      }
      reuseFailureReason = reuseCheck.reason ?? 'capability-liveness-lost';
      reuseFailureDetail = reuseCheck.detail;
    }
    const previousLifecycle = existing?.lifecycle;
    if (existing) {
      if (existing.agentId !== agentId && this.hasActiveRunOnAnotherChannel(channelId, threadId)) {
        throw new ConversationContainerBusyError();
      }
      clearTimeout(existing.idleTimer);
      const closeReason = reuseFailureReason
        ?? (existing.agentId === agentId ? 'provider-or-model-switch' : 'agent-switch');
      await existing.lifecycle.close(closeReason, 'BackendGraphWebSocketService.conversationContainer')
        .catch(error => console.warn('[BackendGraphWS] Failed to close dead conversation container:', error));
      this.conversationContainers.delete(key);
    }
    // Closing an idle or switched ordinary root is a new container launch, so
    // it adopts the current approved CLI selection. Recovery (including silent
    // self-heal on lost capability/container liveness) retains the prior snapshot.
    if (!delegatedJobId && !recoveryCliSnapshot && existing && !reuseFailureReason) {
      const { captureProviderCliSnapshot } = await import('../../backend/providerCliUpdates');
      providerCliSnapshot = await captureProviderCliSnapshot();
      workerMappingKey = JSON.stringify([route ? [route.slug, route.revision, route.connections] : null, providerCliSnapshot]);
    }
    const { createAgentContainerLifecycle } = await import('./AgentContainerLauncher');
    const lifecycle = await createAgentContainerLifecycle({
      kind: delegatedJobId ? 'delegated' : 'chat',
      jobId: delegatedJobId ? String(delegatedJobId) : DecisionAskerJobId.forTopLevelChat(threadId),
      taskIndex: delegatedJobId ? delegatedTaskIndex! : 0,
      provider,
      model, state, providerCliSnapshot, workspacePath,
      recoverExistingWorkspace,
      evictDuplicateOnResume,
      legacyConversationJobId: delegatedJobId ? DecisionAskerJobId.forTopLevelChat(threadId) : undefined,
      persistenceKey,
      ...(workspace ? { workspace } : {}),
      ...(pinnedWorkspaceMode ? { pinnedWorkspaceMode } : {}),
    });
    // The task's first lifecycle (or a legacy task's first wake, sandboxed) pins its mode for every later wake.
    if (delegatedJobId && workspace) {
      await this.workspacePin.pin({ jobId: String(delegatedJobId), taskIndex: delegatedTaskIndex! }, { workspaceMode: storedWorkspaceMode }, lifecycle.workspaceMode);
    }
    const idleTimer = this.armConversationIdle(key, lifecycle);
    this.conversationContainers.set(key, { provider, model, agentId, lifecycle, idleTimer, workerMappingKey, providerCliSnapshot });
    if (reuseFailureReason && previousLifecycle) {
      this.lifecycleReconnectLogger.logReconnect({
        reason:            reuseFailureReason,
        detail:            reuseFailureDetail,
        threadId,
        jobId:             delegatedJobId ? String(delegatedJobId) : DecisionAskerJobId.forTopLevelChat(threadId),
        previousContainer: previousLifecycle.containerName,
        container:         lifecycle.containerName,
        runRotated:        Boolean(lifecycle.capabilityRun && lifecycle.capabilityRun !== previousLifecycle.capabilityRun),
      });
    }
    return lifecycle;
  }

  private async recoverConversationContainer(
    channelId: string,
    threadId: string,
    provider: string,
    state: AgentGraphState,
    lost: import('./AgentContainerLauncher').AgentContainerLifecycle,
    reason = 'container-disappeared',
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
      await lost.close(reason, 'BackendGraphWebSocketService.recoverConversationContainer')
        .catch(error => console.warn('[BackendGraphWS] Failed to close vanished conversation container:', error));
      const rebuilt = await this.conversationContainer(channelId, threadId, provider, state, recoveryCliSnapshot);
      const metadata = state.metadata as any;
      const delegatedJobId = metadata.delegatedJobId ?? metadata.workerModelTask?.jobId;
      this.lifecycleReconnectLogger.logReconnect({
        reason,
        threadId,
        jobId:             delegatedJobId ? String(delegatedJobId) : DecisionAskerJobId.forTopLevelChat(threadId),
        previousContainer: lost.containerName,
        container:         rebuilt.containerName,
        runRotated:        Boolean(rebuilt.capabilityRun && rebuilt.capabilityRun !== lost.capabilityRun),
      });
      return rebuilt;
    } finally {
      recoveryHold.release();
    }
  }

  /**
   * Tear down and re-establish all WebSocket channel subscriptions.
   * Called after system resume to ensure the backend graph executor
   * re-registers its message handlers on the freshly reconnected sockets.
   */
  async reinitialize(): Promise<void> {
    console.log('[BackendGraphWS] reinitialize — re-subscribing to all channels after system resume');
    const queuedSleepResumes = [...this.pendingSleepResumes];
    // System wake recreates subscriptions but does not create a new process;
    // keep this runtime's lease alive so peers cannot mistake it for a crash.
    await this.disposeWithOptions({ preserveRuntimeLease: true });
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
    runStartMessageIds: ReadonlySet<string>;
    runStartPendingSteerIds: ReadonlySet<string>;
    currentSendIds: readonly string[];
  }): Promise<void> {
    const {
      state, channelId, threadId, agentId, quotaWait, policy,
      parkedIdentity, heartbeat, turnCompletions, completionConsumption, emitGraphComplete,
      runStartMessageIds, runStartPendingSteerIds, currentSendIds,
    } = params;
    const { isNewEpisode } = policy.recordWaitState(state, quotaWait);
    const statusText = quotaWait.statusText;
    const handedOffSendIds = await this.pendingHumanTurnIds(
      state, channelId, threadId, runStartMessageIds, runStartPendingSteerIds, currentSendIds,
    );
    this.stampPendingTurnProof(state, 'handedOffPendingUserTurnIds', handedOffSendIds);
    await this.compactPendingTurnProof(state, channelId, threadId);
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
    await saveThreadState(state);
    if (handedOffSendIds.length) {
      try {
        await this.pendingChatTurns.markHandedOff(channelId, threadId, handedOffSendIds, this.runtimeLeaseService.runtimeId);
      } catch (error) {
        // The handoff proof is in the saved thread; the next boot can repair
        // settlement without requeuing quota-owned work.
        console.warn('[BackendGraphWS] Could not settle quota-handoff human sends:', error);
      }
    }
    if (await this.compactPendingTurnProof(state, channelId, threadId)) {
      try {
        await saveThreadState(state);
      } catch (error) {
        // The earlier proof remains safe; the next turn can compact it again.
        console.warn('[BackendGraphWS] Could not persist compacted quota-handoff proof:', error);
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

  /**
   * Builds the restart wake audit. Defaults to the production wiring; tests can
   * replace it with an audit over fake ports without touching real providers.
   */
  parkedTaskWakeAuditFactory: () => ParkedTaskWakeAudit = () => this.productionParkedTaskWakeAudit();

  private productionParkedTaskWakeAudit(): ParkedTaskWakeAudit {
    return new ParkedTaskWakeAudit({
      liveJobs:           () => agentJobProvider.jobs.liveJobs(),
      pendingWait:        (jobId, taskIndex) => agentWaitProvider.repository.current(jobId, taskIndex),
      openDescendants:    threadId => new DelegatedDescendantCounter(() => agentJobProvider.states.refreshLive()).openDescendantsForThread(threadId),
      waitingForDecision: async threadId => GraphRegistry.get(threadId)?.state.metadata.waitingForUser === true
        || await this.hasPendingDecision(threadId).catch(() => true),
      hasPendingWake:     task => this.hasPendingWakeForParkedTask(task),
      // Compare-and-set on the latest task state: a task resumed since the snapshot is never re-parked or re-mirrored.
      park:               async(jobId, taskIndex, request) => Boolean(await agentWaitProvider.parking.parkIfStillParked(jobId, taskIndex, request)),
      restoreMirror:      (jobId, taskIndex, wakeAt, waitReason) => agentWaitProvider.parking.restoreMirrorIfStillParked(jobId, taskIndex, wakeAt, waitReason),
      warn:               message => console.warn(message),
    });
  }

  private hasPendingWakeForParkedTask(task: { threadId: string; channelId?: string }): boolean {
    const { threadId, channelId } = task;
    if (!threadId) return false;
    return this.ownsThreadForCleanup(threadId)
      || (Boolean(channelId) && this.hasParentInputRun(channelId!, threadId))
      || completionInboxStore.hasPendingForThread(threadId)
      || this.inboxRunGuard.hasActiveThread(threadId)
      || this.deliveringDecisionThreads.has(threadId)
      || this.messageWakeAttempts.has(threadId);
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
          alternativeProvider: providerId => this.alternativeQuotaModel(providerId).then(alternative => alternative?.provider),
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
    this.runtimeLeaseService.start();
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
    // Durable requeue is pull-based: recovery never dispatches a chat or gates
    // live sends. A mounted renderer requests the persisted requeue snapshot.
    void this.startupPendingChatTurnRecovery.start();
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
    // The Mac Link receiver persists the jobs-channel envelope before acking it;
    // mirror rehydration runs independently of local runner recovery.
    void agentJobProvider.startRemoteJobs().catch(error => console.warn('[BackendGraphWS] Remote-job recovery failed:', error));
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
    // A failed release/replay must not skip decision retries and job restarts; the next claim releases stale claims again.
    await Promise.resolve().then(() => this.agentInbox.replayPending()).catch(error => console.warn('[BackendGraphWS] Inbox replay failed:', error));
    await this.retryDecisionAnswers();
    // Every parked task must still have a wake source after the restart (its wait row, live work below it or a decision).
    await this.parkedTaskWakeAuditFactory().run().catch(error => console.warn('[BackendGraphWS] Parked task wake audit failed:', error));
    type Job = import('../tools/agents/jobRegistry').AgentJob;
    const keyOf = (task: Job['tasks'][number], index: number) => JSON.stringify([index, task.threadId, task.generation ?? 1]);
    const runningKeys = (job: Job) => new Set(job.tasks.flatMap((task, index) =>
      task.status === 'running' && task.threadId && !task.returnedAt ? [keyOf(task, index)] : []));
    // Undefined until the durable job claim succeeds. A claim consumes one restart
    // attempt for the whole job, not one per sibling or decision recheck.
    const pending = new Map<string, Set<string> | undefined>((await agentJobProvider.jobs.jobsForList(1, false))
      .filter(job => job.createdAt <= this.recoveryCutoff && job.status === 'running' && job.visibility !== 'tab'
        && !job.tasks.some(task => task.remote !== undefined || task.runLocation === 'remote'))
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
      if (!task || task.remote || task.runLocation === 'remote' || task.status !== 'running' || !task.threadId || task.returnedAt || this.recoveryAbort.signal.aborted) return false;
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
        // A decision only delays recovery. Keep the task in the startup re-check
        // set so it can resume once the decision is answered or expires.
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
    const releaseInterruptedBoot = ActiveContainerRecoveryRegistry.shared.begin(expected.threadId);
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
        }, undefined, controller, undefined, () => releaseInterruptedBoot());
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
    }).finally(() => {
      releaseInterruptedBoot();
      this.dispatchedRuns.delete(run);
    });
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
    this.runtimeLeaseService.start();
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
      if (new TurnCancellationPolicy().isCancellation(err) || agentExecutionReadiness.draining) return;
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

  private peerInboxHandler?: PeerInboxMessageHandler;

  /** Lazy so bare test instances (Object.create) still get one; owns peer hop counting. */
  private get peerInboxMessages(): PeerInboxMessageHandler {
    return this.peerInboxHandler ??= new PeerInboxMessageHandler({
      inbox: () => this.agentInbox,
      resolver: () => this.inboxReceiverResolver,
      emit: (channel, type, data) => this.emitMessage(channel, type, data),
      receiptStatus: receipt => mapInboxReceiptToA2aStatus(receipt),
      heartbeat: {
        targetsSingleton: target => this.heartbeatThreadIdentity.targetsSingleton(target.channel, target.threadId),
        enqueue: async (entry, wake) => {
          const inserted = await agentCompletionProvider.heartbeatInbox.enqueueChannelMessage({
            envelope: entry.envelope,
            target: { ...entry.target, channel: HEARTBEAT_CHANNEL_ID, threadId: HeartbeatThreadIdentity.THREAD_ID, agentId: HeartbeatThreadIdentity.AGENT_ID },
          });
          if (wake) this.requestHeartbeatWake('channel-message');
          return inserted;
        },
      },
    });
  }

  private async handleChannelMessage(
    channelId: string,
    _triggerType: 'sulla-desktop' | 'heartbeat',
    msg: WebSocketMessage,
  ): Promise<void> {
    const candidateThread = (msg.data as { threadId?: unknown } | null)?.threadId;
    if (msg.type === 'resume_snapshot') {
      const data = msg.data as { turns?: unknown; failedTurns?: unknown } | null;
      if (Array.isArray(data?.turns) || Array.isArray(data?.failedTurns)) return;
      const threadId = typeof candidateThread === 'string' ? candidateThread : '';
      if (!threadId) return;
      const turns = await this.pendingChatTurns.resumeSnapshot(channelId, threadId);
      const failedTurns = await this.pendingChatTurns.failedResumeAttempts(channelId, threadId);
      this.emitMessage(channelId, 'resume_snapshot_result', {
        threadId,
        turns: turns.map(turn => this.toResumeSnapshotTurn(turn)),
        failedTurns: failedTurns.map(turn => this.toResumeSnapshotTurn(turn)),
      });
      return;
    }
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
      try {
        await this.pendingChatTurns.cancelOwned(channelId, stopThreadId, this.runtimeLeaseService.runtimeId);
      } catch (error) {
        console.warn('[BackendGraphWS] Could not cancel pending human turns for stopped thread:', error);
      }
      // Capture scoped run/activity before stop handlers and abort mutate state.
      this.recordBackendStopSnapshot(stopThreadId, relayRun?.id);
      this.suspendedRuns?.delete(stopKey);
      this.pendingSleepResumes?.delete(stopKey);
      this.activeAborts.get(stopKey)?.stop();
      relayRun?.controller.abort();
      for (const wait of this.readinessWaits?.get(stopKey) ?? []) wait.abort();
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
      await this.peerInboxMessages.handle(channelId, typeof msg.data === 'string' ? {} : msg.data);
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
      ...(rawHumanSend?.explicitSendNow === true ? { explicitSendNow: true } : {}),
    } : undefined;

    const suppliedContent = typeof humanData?.content === 'string' ? humanData.content.trim() : '';
    const suppliedAttachments = Array.isArray(humanData?.metadata?.attachments) && humanData.metadata.attachments.length > 0;
    const suppliedFiles = Array.isArray(humanData?.metadata?.fileReferences) && humanData.metadata.fileReferences.length > 0;
    if (send && humanThreadId && !suppliedContent && !suppliedAttachments && !suppliedFiles) {
      this.rejectHumanSend(channelId, humanThreadId, send);
      return;
    }

    if (msg.type === 'cancel_human_send') {
      const threadId = humanThreadId;
      const rawSendIds: unknown = humanData?.sendIds;
      if (!threadId) return;
      const validSendIds = new Set<string>();
      if (Array.isArray(rawSendIds)) {
        for (const id of rawSendIds) {
          if (typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)) validSendIds.add(id);
        }
      }
      const validSendIdList = [...validSendIds];
      const cancellableSendIds = validSendIdList.filter(sendId => !this.humanSendReceipts.has(this.humanSendKey(channelId, threadId, sendId)));
      let durableCancellation = true;
      if (cancellableSendIds.length) {
        try {
          await this.pendingChatTurns.cancel(channelId, threadId, cancellableSendIds);
        } catch (error) {
          durableCancellation = false;
          console.warn('[BackendGraphWS] Could not persist human-send cancellation:', error);
        }
      }
      for (const sendId of validSendIdList) {
        const key = this.humanSendKey(channelId, threadId, sendId);
        const prior = this.humanSendReceipts.get(key);
        const cancelledSend: HumanSendDispatch = {
          sendId,
          route: prior?.route ?? (rawHumanSend?.route === 'new_turn' ? 'new_turn' : 'steer'),
          path: prior?.path ?? (rawHumanSend?.path === 'queued' ? 'queued' : 'injected'),
          enqueuedAtMs,
        };
        if (prior) {
          // Cancellation can race an already accepted send. Acceptance owns the
          // stable ID now; replay its receipt rather than cancelling its ledger row.
          this.emitHumanSendReceipt(channelId, cancelledSend, threadId, 'accepted', prior.deliveredLive, prior.durable ?? true);
          continue;
        }
        if (!durableCancellation) {
          this.emitHumanSendReceipt(channelId, cancelledSend, threadId, 'deferred');
          continue;
        }
        this.humanSendReceipts.delete(key);
        this.humanSendDurability.delete(key);
        this.cancelledHumanSends.add(key);
        this.humanSendInFlight.delete(key);
        if (this.cancelledHumanSends.size > 2048) {
          const oldest = this.cancelledHumanSends.values().next().value as string | undefined;
          if (oldest) this.cancelledHumanSends.delete(oldest);
        }
        this.emitHumanSendReceipt(channelId, cancelledSend, threadId, 'cancelled');
      }
      return;
    }

    if (send && humanThreadId && msg.type !== 'user_message' && msg.type !== 'inject_message') {
      const key = this.humanSendKey(channelId, humanThreadId, send.sendId);
      const prior = this.humanSendReceipts.get(key);
      if (prior) {
        this.emitHumanSendReceipt(channelId, { ...send, route: prior.route, path: prior.path }, humanThreadId, 'accepted', prior.deliveredLive, prior.durable ?? true);
      } else {
        this.emitHumanSendReceipt(channelId, send, humanThreadId, 'rejected');
      }
      return;
    }

    const sendKey = sendId && humanThreadId ? this.humanSendKey(channelId, humanThreadId, sendId) : undefined;
    const priorReceipt = sendKey ? this.humanSendReceipts.get(sendKey) : undefined;
    if (send && sendKey) {
      if (this.cancelledHumanSends.has(sendKey)) {
        this.emitHumanSendReceipt(channelId, send, humanThreadId!, 'cancelled');
        return;
      }
      if (this.humanSendInFlight.has(sendKey)) return;
      this.humanSendInFlight.add(sendKey);
      // Keep the old receipt for DB-outage fail-open decisions, but always let
      // the durable row decide whether a resend is already accepted or was
      // requeued by a peer after this process's lease went stale.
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

    // Heartbeat-channel messages belong to the leased singleton cycle, never a
    // direct graph dispatch or a steer into a stable `heartbeat` graph state.
    // Only the singleton thread (or a bare/legacy heartbeat address) is intercepted;
    // a Heartbeat child task thread on this channel takes the normal path below.
    if (this.heartbeatThreadIdentity.targetsSingleton(channelId, humanThreadId)
        && (msg.type === 'user_message' || msg.type === 'inject_message')) {
      const data = typeof msg.data === 'string' ? { content: msg.data } : (msg.data as any);
      const content = (data?.content ?? '').trim();
      const metadata = data?.metadata as Record<string, unknown> | undefined;
      const attachments = Array.isArray(metadata?.attachments) ? metadata.attachments : [];
      const fileReferences = Array.isArray(metadata?.fileReferences) ? metadata.fileReferences : [];
      const body = this.heartbeatChannelMessageBody(content, attachments, fileReferences);
      if (!body) {
        releaseInFlightSend(true);
        return;
      }
      const messageThreadId = this.heartbeatThreadIdentity.canonicalizeChannelThreadId(HEARTBEAT_CHANNEL_ID,
        typeof data?.threadId === 'string' ? data.threadId : HeartbeatThreadIdentity.THREAD_ID);
      try {
        await this.enqueueHeartbeatChannelMessage(body, {
          messageId: send?.sendId,
          from: 'human',
          kind: 'human',
          threadId: messageThreadId,
        });
      } catch (error) {
        releaseInFlightSend(true);
        throw error;
      }
      if (send) this.acceptHumanSend(channelId, humanThreadId || messageThreadId, { ...send, route: 'idle', path: 'queued' }, false);
      else releaseInFlightSend(false);
      return;
    }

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
      for (const id of this.humanSendIds(send)) {
        const key = this.humanSendKey(channelId, humanThreadId ?? routeThreadId, id);
        this.humanSendReceipts.delete(key);
        this.humanSendDurability.delete(key);
      }
      this.rejectHumanSend(channelId, routeThreadId, { ...send, route: 'new_turn', path: 'queued' });
      return;
    }
    if (send && humanThreadId) {
      let acceptance: { accepted: boolean; dispatch: boolean; durable: boolean; deferred?: boolean };
      try {
        const result = await this.pendingChatTurns.accept({
          channelId,
          threadId: humanThreadId,
          sendId: send.sendId,
          triggerType: _triggerType,
          message: suppliedContent,
          scopedWorkflowId: typeof incomingMetadata?.workflowId === 'string' ? incomingMetadata.workflowId : undefined,
          overrideAgentId: typeof incomingMetadata?.agentId === 'string' ? incomingMetadata.agentId : undefined,
          inputSource: typeof incomingMetadata?.inputSource === 'string' ? incomingMetadata.inputSource : undefined,
          metadata: { ...(incomingMetadata ?? {}), humanSend: send },
          // User retries retire the old sendId and submit a fresh one; never
          // silently reopen a terminal ledger row under its previous identity.
          allowRetry: false,
          explicitSendNow: send.explicitSendNow === true,
        }, this.runtimeLeaseService.runtimeId);
        acceptance = result;
      } catch (error) {
        if (priorReceipt) {
          this.deferHumanSend(channelId, humanThreadId, send);
          return;
        }
        // A database outage must not gate live chat. The renderer keeps this
        // sendId persisted as accepted_unconfirmed until the turn ends.
        console.warn('[BackendGraphWS] Durable human-send acceptance failed open:', error);
        acceptance = { accepted: true, dispatch: true, durable: false };
      }
      if (!acceptance.accepted) {
        if (acceptance.deferred) {
          this.deferHumanSend(channelId, humanThreadId, send);
          return;
        }
        for (const id of this.humanSendIds(send)) this.humanSendReceipts.delete(this.humanSendKey(channelId, humanThreadId, id));
        this.rejectHumanSend(channelId, humanThreadId, send);
        return;
      }
      for (const id of this.humanSendIds(send)) this.humanSendDurability.set(this.humanSendKey(channelId, humanThreadId, id), acceptance.durable);
      if (!acceptance.dispatch) {
        this.acceptHumanSend(channelId, humanThreadId, send);
        return;
      }
      for (const id of this.humanSendIds(send)) this.humanSendReceipts.delete(this.humanSendKey(channelId, humanThreadId, id));
    }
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
        // Run in flight — steer it without starting a new execution
        const attachments = data?.metadata?.attachments as any[] | undefined;
        const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
        const files = Array.isArray(data?.metadata?.fileReferences) ? data.metadata.fileReferences : [];
        const fileContext = files.length ? `\n\n<attached_files>\n${ files.map((file:any) => `- ${ file.name ?? file.path } · file ${ file.fileId } · version ${ file.versionId } · path ${ file.path }`).join('\n') }\nWhen returning one of these files, include a sulla-file:// link with fileId, version, path, and name query parameters so Desktop renders a durable file card.\n</attached_files>` : '';
        const contextualContent = `${ content }${ fileContext }`;
        const messageContent: any = hasAttachments
          ? [{ type: 'text', text: contextualContent }, ...attachments.filter((a: any) => a?.type === 'image' && a?.source?.type === 'base64')]
          : contextualContent;

        const steerSend: HumanSendDispatch | undefined = send ? { ...send, route: 'steer', path: 'injected' } : undefined;
        const stableMessageId = send ? `user_${ send.sendId }` : undefined;
        const alreadyAppended = stableMessageId
          ? existing.state.messages.some((message: any) => message?.id === stableMessageId)
          : false;
        if (alreadyAppended && send) {
          const priorMessage = existing.state.messages.find((message: any) => message?.id === stableMessageId);
          if (priorMessage) priorMessage.metadata = { ...(priorMessage.metadata ?? {}), humanSendDurable: this.humanSendIsDurable(channelId, threadId, send) };
        }
        const takenLive = alreadyAppended || injectSteer(existing.state, {
          id:        stableMessageId ?? nextMessageId(),
          role:      'user',
          content:   messageContent,
          timestamp: Date.now(),
          metadata:  {
            ...data?.metadata,
            ...(send ? { humanSendId: send.sendId, humanSendIds: this.humanSendIds(send), humanSendEnqueuedAtMs: send.enqueuedAtMs,
              humanSendDurable: this.humanSendIsDurable(channelId, threadId, send) } : {}),
            source: data?.metadata?.source || 'inject',
            inputSource: data?.metadata?.inputSource || 'keyboard',
          },
        } as any, steerSend ? { onDelivered: () => this.markHumanSendDeliveredLive(channelId, threadId, steerSend) } : {});
        if (steerSend) {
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
        const stableMessageId = send ? `user_${ send.sendId }` : undefined;
        const alreadyAppended = stableMessageId
          ? delegatedState.messages.some((message: any) => message?.id === stableMessageId)
          : false;
        if (alreadyAppended && send) {
          const priorMessage = delegatedState.messages.find((message: any) => message?.id === stableMessageId);
          if (priorMessage) priorMessage.metadata = { ...(priorMessage.metadata ?? {}), humanSendDurable: this.humanSendIsDurable(channelId, delegatedThreadId, send) };
        }
        const takenLive = alreadyAppended || injectSteer(delegatedState, {
          id:        stableMessageId ?? nextMessageId(),
          role:      'user',
          content,
          timestamp: Date.now(),
          metadata:  {
            ...data?.metadata,
            ...(send ? { humanSendId: send.sendId, humanSendIds: this.humanSendIds(send), humanSendEnqueuedAtMs: send.enqueuedAtMs,
              humanSendDurable: this.humanSendIsDurable(channelId, delegatedThreadId, send) } : {}),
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

    const route: HumanSendRoute = threadIdFromMsg && this.activeAborts.has(this.abortKey(channelId, threadIdFromMsg)) ? 'new_turn' : 'idle';
    const acceptedSend: HumanSendDispatch | undefined = send ? {
      ...send,
      route,
      path: 'sent_fresh',
    } : undefined;
    const dispatchMetadata = {
      ...metadata,
      workerMappingNewHumanTurn: isWorkerMappingHumanTurn(msg.type, channelId, metadata),
      ...(acceptedSend ? { humanSend: acceptedSend } : {}),
      humanTurnAcceptedSeq,
    };
    const dispatch = this.dispatchToAgent(channelId, _triggerType, content, threadIdFromMsg, scopedWorkflowId, overrideAgentId, inputSource, dispatchMetadata);
    if (acceptedSend && threadIdFromMsg) {
      void dispatch.then(status => {
        if (status !== 'accepted') this.rejectHumanSend(channelId, threadIdFromMsg, acceptedSend);
      }).catch(() => this.rejectHumanSend(channelId, threadIdFromMsg, acceptedSend));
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

  private heartbeatChannelMessageBody(content: string, attachments: unknown[], fileReferences: unknown[]): string {
    const fileContext = fileReferences.length
      ? `Attached files queued with this message:\n${ fileReferences.map(file => {
        const value = file && typeof file === 'object' ? file as Record<string, unknown> : {};
        return `- ${ String(value.name ?? value.path ?? 'file') } · file ${ String(value.fileId ?? 'unknown') } · version ${ String(value.versionId ?? 'unknown') } · path ${ String(value.path ?? 'unknown') }`;
      }).join('\n') }`
      : '';
    const attachmentContext = attachments.length
      ? `[${ attachments.length } attachment${ attachments.length === 1 ? '' : 's' } queued with this message.]`
      : '';
    return [content, fileContext, attachmentContext].filter(Boolean).join('\n\n').trim();
  }

  private async enqueueHeartbeatChannelMessage(message: string, options: {
    messageId?: string;
    from?: string;
    kind?: AgentInboxEntry['envelope']['kind'];
    threadId?: string;
  } = {}): Promise<boolean> {
    const threadId = this.heartbeatThreadIdentity.canonicalizeChannelThreadId(HEARTBEAT_CHANNEL_ID,
      options.threadId || HeartbeatThreadIdentity.THREAD_ID);
    const inserted = await agentCompletionProvider.heartbeatInbox.enqueueChannelMessage({
      target: { channel: HEARTBEAT_CHANNEL_ID, threadId, agentId: HeartbeatThreadIdentity.AGENT_ID },
      envelope: {
        from: options.from || 'heartbeat-channel',
        kind: options.kind || 'peer',
        body: message,
        ids: { messageId: options.messageId || nextMessageId(), threadId },
      },
    });
    this.requestHeartbeatWake('channel-message');
    return inserted;
  }

  private requestHeartbeatWake(reason: string): void {
    if (!this.heartbeatWakeRequester) {
      console.warn(`[BackendGraphWS] Heartbeat ${ reason } is queued but no Heartbeat wake requester is wired; entries remain pending.`);
      return;
    }
    try {
      this.heartbeatWakeRequester.requestWake(reason);
    } catch (error) {
      console.warn(`[BackendGraphWS] Heartbeat ${ reason } wake request failed; entries remain pending:`, error);
    }
  }

  /** Never run another conversation's turn inside the caller's container/transport scope. */
  dispatchToAgent(...args: DispatchToAgentArgs): Promise<AgentInboxDeliveryReceipt> {
    return AmbientAgentScope.active()
      ? AmbientAgentScope.exit(() => this.dispatchToAgentInScope(...args))
      : this.dispatchToAgentInScope(...args);
  }

  private dispatchToAgentInScope(channelId: string, triggerType: string, message: string, threadIdFromMsg?: string, scopedWorkflowId?: string, overrideAgentId?: string, inputSource?: string, metadata?: Record<string, any>, decisionInputs?: DecisionAnswerDeliveryInput[], relayController?: AbortController, heartbeat?: ChatHeartbeatDeliveryOptions, onGraphStart?: () => void, onCompletionWakeHandedOff?: (entries: PendingCompletion[]) => void, onCompletionWakeAcknowledged?: (entries: PendingCompletion[]) => void): Promise<AgentInboxDeliveryReceipt> {
    if (this.heartbeatThreadIdentity.targetsSingleton(channelId, threadIdFromMsg)) {
      return this.enqueueHeartbeatChannelMessage(message, {
        from: typeof metadata?.source === 'string' ? metadata.source : 'heartbeat-channel',
        kind: 'peer',
        threadId: threadIdFromMsg,
      }).then(() => 'accepted');
    }
    const threadId = threadIdFromMsg || nextThreadId();
    const key = this.abortKey(channelId, threadId);
    const controller = relayController ?? new AbortController();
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
    // Wake-time recovery redispatches only nudge a thread to continue. A live run on
    // the thread already is that continuation, so they never supersede it.
    const recoveryRedispatch = metadata?.source === 'system_resume' || metadata?.source === 'provider_quota_resume' || restartTurn;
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
    let parkedForQuotaWait = false;
    let loopGuardRejected = false;
    const loopGuardInputMessageIds = new Set<string>();
    let runStartMessageIds = new Set<string>();
    let runStartPendingSteerIds = new Set<string>();
    let turnHumanSendIds: string[] = metadata?.humanSend
      ? this.humanSendIds(metadata.humanSend as HumanSendDispatch)
      : [];
    let turnTiming: TurnTiming | undefined;
    let turnTimingLifecycle: TurnTimingDispatchLifecycle | undefined;
    let turnOutcome: TurnTimingOutcome = 'ok';
    const abortKey = this.abortKey(channelId, threadId);
    let runAbort: AbortService | undefined, relayAbortBridge: AbortSignalBridge | undefined;
    // Set only for a dormant parked job (no live in-process waiter) this turn
    // is waking. Re-parked in the finally block if the turn ends without the
    // job completing, so job/task status stays truthful for the turn's whole
    // duration rather than lying 'parked' while it is actually executing.
    let wakeTurnToRepark: { jobId: string; taskIndex: number } | undefined;
    let releaseContainerBoot: (() => void) | undefined;
    const finishContainerBoot = () => {
      releaseContainerBoot?.();
      releaseContainerBoot = undefined;
    };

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
      // A wake that only re-offers input a no_progress_park task already consumed runs no turn.
      const dormantSilentTurns = new DormantSilentTurnSettler({ getTask: async(jobId, taskIndex) => (await agentJobProvider.service.getJob(jobId))?.tasks[taskIndex], updateJobTask: (jobId, taskIndex, patch) => agentJobProvider.service.updateJobTask(jobId, taskIndex, patch), markJobMessagesDelivered: (ids, deliveredThreadId) => AgentJobMessagingModel.markMessagesDelivered(ids, deliveredThreadId), pendingWait: (jobId, taskIndex) => agentWaitProvider.repository.pending(jobId, taskIndex), openDescendants: threadId => new DelegatedDescendantCounter(() => agentJobProvider.states.refreshLive()).openDescendantsForThread(threadId) });
      if (!decisionTurn && !restartTurn && parkedIdentity?.task.status === 'parked' && await dormantSilentTurns.ignoreStaleWake(parkedIdentity.task, metadata, threadId)) return 'accepted';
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
      runStartMessageIds = new Set((state.messages as any[]).flatMap(message => typeof message?.id === 'string' ? [message.id] : []));
      runStartPendingSteerIds = new Set((state.messages as any[]).flatMap(message =>
        message?.metadata?.steerPending === true && typeof message?.id === 'string' ? [message.id] : []));
      if (recoveryRedispatch && this.activeAborts.get(abortKey)?.aborted === false) {
        // R4: never supersede the live run. A resume nudge is only 'accepted' once it is
        // actually delivered into that run (the way handleParentInput steers it); otherwise
        // it is 'deferred' and its coordinator keeps the target queued. No new run starts
        // here and no timer is armed, so a deferred resume cannot spin into empty re-wakes.
        if (restartTurn) {
          console.log(`[BackendGraphWS] Skipping ${ metadata?.source } redispatch for ${ threadId }: a run on this thread is already active.`);
          return 'accepted';
        }
        const delivered = message.trim().length > 0 && this.injectActiveParentInput(channelId, threadId, 'orchestrator', message,
          { ...metadata, inputSource: metadata?.inputSource || 'system' }, []);
        console.log(`[BackendGraphWS] ${ delivered ? 'Steered' : 'Deferred' } ${ metadata?.source } nudge for ${ threadId }: a run on this thread is already active.`);
        return delivered ? 'accepted' : 'deferred';
      }
      if (decisionTurn || restartTurn) {
        if (this.decisionThreadOwned(channelId, threadId)) return 'deferred';
        if (restartTurn && (this.recoveryAbort.signal.aborted || this.deliveringDecisionThreads.has(threadId))) return 'deferred';
        runAbort = new AbortService();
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
        // Hold the recovery tracker across the dormant wake transition (status 'running' ->
        // container boot) so AgentLivenessReconciler never flags the waking task lost.
        releaseContainerBoot ??= ActiveContainerRecoveryRegistry.shared.begin(threadId);
        const wakeWaitId = metadata?.source === 'agent_wait_timer' && typeof metadata.waitId === 'string'
          ? metadata.waitId
          : undefined;
        if (wakeWaitId) {
          await agentJobLifecycle.beginWakeTurn(parkedIdentity.job.jobId, parkedIdentity.taskIndex, { excludeWaitId: wakeWaitId });
        } else {
          await agentJobLifecycle.beginWakeTurn(parkedIdentity.job.jobId, parkedIdentity.taskIndex);
        }
        wakeTurnToRepark = { jobId: parkedIdentity.job.jobId, taskIndex: parkedIdentity.taskIndex };
        assertDecisionOwner();
      } else if (restartTurn) {
        releaseContainerBoot ??= ActiveContainerRecoveryRegistry.shared.begin(threadId);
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
      if (recoveryRedispatch && prior && prior !== runAbort && !prior.aborted) {
        if (wakeTurnToRepark) {
          const claim = wakeTurnToRepark;
          wakeTurnToRepark = undefined;
          await agentJobLifecycle.endDormantWakeTurn(claim.jobId, claim.taskIndex);
        }
        return 'accepted';
      }
      if (prior && prior !== runAbort) {
        try {
          prior.abort(`superseded-by:${ metadata?.source ?? inputSource ?? 'new-turn' }`);
        } catch {
          // already aborted
        }
        this.activeAborts.delete(abortKey);
      }

      // Create abort service for this run.
      // Set state first so stop_run can't race between activeAborts and state.
      const abort = runAbort ?? new AbortService();
      runAbort = abort; if (relaySignal) relayAbortBridge = new AbortSignalBridge(relaySignal, abort);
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
      turnHumanSendIds = humanSend ? this.humanSendIds(humanSend) : [];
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
      const inputMessageId = humanSend ? `user_${ humanSend.sendId }` : undefined;
      const alreadyAppended = !!inputMessageId && (state.messages as any[]).some(existing => existing?.id === inputMessageId);
      const humanSendDurable = humanSend ? this.humanSendIsDurable(channelId, threadId, humanSend) : undefined;
      if (alreadyAppended && humanSend) {
        const priorMessage = (state.messages as any[]).find(existing => existing?.id === inputMessageId);
        if (priorMessage) priorMessage.metadata = { ...(priorMessage.metadata ?? {}), humanSendDurable };
      }
      const appendMainInput = !alreadyAppended && (!separateCompletionInputs || Boolean(contextualMessage) || hasAttachments || Boolean(humanSend));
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
        const inputMessage = {
          id:        humanSend ? `user_${ humanSend.sendId }` : nextMessageId(),
          role:      'user',
          content:   messageContent,
          timestamp: Date.now(),
          metadata:  {
            ...metadata,
            ...(humanSend ? { humanSendId: humanSend.sendId, humanSendIds: this.humanSendIds(humanSend),
              humanSendEnqueuedAtMs: humanSend.enqueuedAtMs, humanSendDurable } : {}),
            ...(deferredStalls.length ? { completionEntries: regularCompletions } : {}),
            ...(parentInputWait.length ? { parentInputWait } : {}),
            source: metadata?.source || 'backend',
            inputSource: inputSource || 'keyboard',
          },
        } as any;
        loopGuardInputMessageIds.add(inputMessage.id);
        if (!(state.metadata as any).isSubAgent) (state.metadata as any).clientRunId = inputMessage.id;
        if (Array.isArray(metadata?.parentInputWait) && metadata.parentInputWait.length) {
          injectSteer(state as any, inputMessage, {
            recorder: this.parentInputWaitRecorder,
            onConsumed: this.parentInputAcknowledger(channelId, threadId, metadata.parentInputWait, metadata, completionConsumption),
          });
        } else DeferredStallInput.appendActionable(state, inputMessage);
        for (const record of generatedParentInputWait) this.parentInputWaitRecorder.injected(record);
      }
      // Replayed sends can already have their stable user_<sendId> transcript
      // row. The durable ledger still owns the receipt; never append a copy.
      if (humanSend) this.acceptHumanSend(channelId, threadId, humanSend);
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
          emitGraphComplete: false, runStartMessageIds, runStartPendingSteerIds, currentSendIds: turnHumanSendIds,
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
      const silentTurn = dormantSilentTurns.begin(state, metadata, parkedIdentity?.task);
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
        await turnTimingLifecycle.executeGraph(() => this.runInConversationContainer(state!, channelId, threadId, () => { assertDecisionOwner(); finishContainerBoot(); onGraphStart?.(); return graph.execute(state, startNode) }, message => this.emitMessage(channelId, 'assistant_message', {
          content: message, role: 'assistant', kind: 'progress', thread_id: threadId,
        }), runAbort?.signal, assertDecisionOwner), runAbort?.signal);
      } else {
        assertDecisionOwner();
        await turnTimingLifecycle.executeGraph(() => {
          assertDecisionOwner();
          finishContainerBoot();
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
        silentOnly: silentTurn.silentOnly(),
      });
      // A dormant task that answered only "[SILENT]" re-parks with no timer (no_progress_park).
      if (wakeTurnToRepark) await silentTurn.settle(wakeTurnToRepark.jobId, wakeTurnToRepark.taskIndex);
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
      // A cancelled run (Stop, superseded, shutdown) ends quietly: an aborted run signal, a top-level
      // AbortError, or a wake-gate cancellation. A provider error wrapping an AbortError still surfaces.
      const runCancelled = new TurnCancellationPolicy().isCancellation(err, runAbort?.signal);
      const quotaPolicy = state && !runCancelled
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
          emitGraphComplete: true, runStartMessageIds, runStartPendingSteerIds, currentSendIds: turnHumanSendIds,
        });
        if (decisionTurn) {
          const { decisionService } = await import('./DecisionService');
          await decisionService.finishAnswers(answerInputs, threadId, true);
        }
        parkedForQuotaWait = true;
        turnConsumedInput = true;
      } else if (runCancelled) {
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
        // A run that registered an abort and was then replaced has its failure logged, never posted.
        // A turn that never registered a runAbort cannot be superseded, so its failure always shows.
        if (!runAbort || isCurrentRun()) {
          this.emitMessage(channelId, 'assistant_message', {
            content,
            role:      'assistant',
            thread_id: threadId,
            runEnded:  true,
          });
        }
        // The error has been surfaced to this chat. Keep this send terminal
        // without adding it to the failed-resume list, which would surface the
        // same error again after restart. Aborts take a separate path above.
        try {
          await this.pendingChatTurns.markCompleted(channelId, threadId, turnHumanSendIds, this.runtimeLeaseService.runtimeId);
        } catch (error) {
          console.warn('[BackendGraphWS] Could not settle errored human sends:', error);
        }
      }
    } finally {
      try { turnTimingLifecycle?.finish() } catch { /* perf logging must not change turn settlement */ }
      relayAbortBridge?.dispose();
      if (state && isCurrentRun()) delete state.metadata.reportingDecisionFollowUp;
      if (decisionTurn && !turnConsumedInput) {
        try { const { decisionService } = await import('./DecisionService'); await decisionService.finishAnswers(answerInputs, threadId, false) } catch { /* Lease recovery restores the saved answer without replaying it. */ }
      }
      try {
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
            finishContainerBoot();
            // Settlement can fail, and ordinary turns can be superseded
            // during its awaits. Only release this turn's own bookkeeping.
            if (isCurrentRun()) {
              this.activeAborts.delete(abortKey);
              this.rearmConversationIdle(threadId);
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
          const answeredSendIds = state && turnOutcome === 'ok' && turnConsumedInput
            && !parkedForQuotaWait && !runAbort?.signal.aborted && state.metadata.cycleComplete === true
            ? await this.pendingHumanTurnIds(
              state, channelId, threadId, runStartMessageIds, runStartPendingSteerIds, turnHumanSendIds,
            )
            : [];
          const completedFailOpenSendIds = state && turnOutcome === 'ok' && turnConsumedInput
            && !parkedForQuotaWait && !runAbort?.signal.aborted
            ? await this.pendingHumanTurnIds(
              state, channelId, threadId, runStartMessageIds, runStartPendingSteerIds, turnHumanSendIds, 'non-durable', false,
            )
            : [];
          if (state && answeredSendIds.length) this.stampPendingTurnProof(state, 'answeredPendingUserTurnIds', answeredSendIds);
          if (state) await this.compactPendingTurnProof(state, channelId, threadId);
          let threadStateSaved = false;
          if (state) {
            try {
              await saveThreadState(state);
              threadStateSaved = true;
            } catch (error) {
              console.error(`[BackendGraphWS] Failed to save thread ${ threadId } after dispatch:`, error);
            }
          }
          if (threadStateSaved && answeredSendIds.length) {
            try {
              await this.pendingChatTurns.markCompleted(channelId, threadId, answeredSendIds, this.runtimeLeaseService.runtimeId);
            } catch (error) {
              // The same saved turn-end proof lets the next boot settle this row.
              console.warn('[BackendGraphWS] Could not settle answered human sends:', error);
            }
          }
          if (completedFailOpenSendIds.length) {
            // Fail-open acceptance can race its 2.5s timeout after COMMIT. The
            // message is consumed, but excluded from transcript proof; this
            // direct settle is a no-op when no ledger row exists.
            try {
              await this.pendingChatTurns.markCompleted(channelId, threadId, completedFailOpenSendIds, this.runtimeLeaseService.runtimeId);
            } catch (error) {
              console.warn('[BackendGraphWS] Could not settle fail-open human sends:', error);
            }
          }
          if (state && await this.compactPendingTurnProof(state, channelId, threadId)) {
            try {
              await saveThreadState(state);
            } catch (error) {
              // The earlier proof remains safe; the next turn can compact it again.
              console.warn('[BackendGraphWS] Could not persist compacted answered-turn proof:', error);
            }
          }

          if (!loopGuardRejected) this.appendQueuedHeartbeats(heartbeatGate, state);

          if (decisionTurn && this.activeAborts.has(abortKey)) return;

          // A steer that landed after the agent's last look at the transcript
          // would otherwise sit unread in an idle thread. Run it as a new turn.
          // Skipped when the run was stopped by the user — stop means stop.
          let leftovers = !loopGuardRejected && !parkedForQuotaWait && state && !runAbort?.signal.aborted ? takePendingSteers(state as any) : [];
          // Never re-dispatch input an earlier prompt already delivered.
          if (state) leftovers = DeliveredSteerLedger.freshLeftovers(state as any, leftovers).fresh;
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
      } finally {
        finishContainerBoot();
      }
    }
    return turnConsumedInput ? 'accepted' : 'failed';
  }

  // ------------------------------------------------------------------
  // Shared helpers
  // ------------------------------------------------------------------

  private isHumanRunInput(metadata: Record<string, any> | undefined, decisionTurn: boolean, inputSource?: string): boolean {
    if (metadata?.trustLevel === 'information_only' || metadata?.remoteA2a?.origin?.trustLevel === 'information_only') return false;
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
