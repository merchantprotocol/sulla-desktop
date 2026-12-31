// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SystemClock } from '@sulla/foundation';
import Logging from '@pkg/utils/logging';
import { DesktopPostgresConnection } from '../Database/DesktopPostgresConnection';
import { AgentJobMessagingRepository } from '../Repositories/AgentJobMessagingRepository';
import { AgentJobReviewItemRepository } from '../Repositories/AgentJobReviewItemRepository';
import { AgentJobRepository } from '../Repositories/AgentJobRepository';
import { AgentJobChildrenQuery } from '../Repositories/AgentJobChildrenQuery';
import { ConversationTitleRepository } from '../Repositories/ConversationTitleRepository';
import { StrandedEpisodeRepository } from '../Repositories/StrandedEpisodeRepository';
import { CompletionAcknowledgementService } from '../Services/CompletionAcknowledgementService';
import { AgentJobService } from '../Services/AgentJobService';
import { AgentFleetProjectionService } from '../Services/AgentFleetProjectionService';
import { AgentJobFailureLogger } from '../Services/AgentJobFailureLogger';
import { AgentJobMutationQueue, AgentStateService } from '../Services/AgentStateService';
import { JobIdGenerator } from '../Services/JobIdGenerator';
import { JobRecoveryService } from '../Services/JobRecoveryService';
import { JobRuntimeRegistry } from '../Services/JobRuntimeRegistry';
import { JobTaskLocator } from '../Services/JobTaskLocator';
import { StrandedManagerAlertService } from '../Services/StrandedManagerAlertService';
import { StrandedManagerDetector } from '../Services/StrandedManagerDetector';
import { StrandedManagerScheduler } from '../Services/StrandedManagerScheduler';
import { RunActivityManagerActivitySource, type RunActivityReader } from '../Services/RunActivityManagerActivitySource';
import { JobStopService } from '../Services/JobStopService';
import { JobWrapUpService, type JobWrapUpMessageSender } from '../Services/JobWrapUpService';
import { JobCompletionDelivery } from '../../tools/agents/jobDelivery';
import { completionInboxStore } from '../../services/AgentCompletionInbox';
import { postgresClient } from '../../database/PostgresClient';
import { RunActivity } from '../../services/RunActivity';
import { GraphRegistry } from '../../services/GraphRegistry';
import { AgentTaskActivityProjector } from '../Services/AgentTaskActivityProjector';
import { ReviewObligationGate } from '../Services/ReviewObligationGate';
import { resolveAgentIdentity } from '../../utils/agentIdentity';
import { AgentJobCustodyRepository } from '../Repositories/AgentJobCustodyRepository';
import { JobCustodyService } from '../Services/JobCustodyService';
import { JobCustodyAuthorityPolicy, TopLevelHumanSessionAuthorityRule } from '../Services/JobCustodyAuthorityPolicy';
import { CustodyCallerVerifier } from '../Services/CustodyCallerVerifier';
import { GraphRegistryTopLevelConversationRegistry } from '../Services/GraphRegistryTopLevelConversationRegistry';
import { GraphRegistryOwnerPresence } from '../Services/GraphRegistryOwnerPresence';
import { JobTaskCustodyLineage, MainCustodyOwnerLiveness, MainStrandedOwnerDetector } from '../Services/MainCustodyOwnerLiveness';
import { NoopCustodyChangeNotifier } from '../Services/JobCustodyTypes';
import { AgentWorkSleepPrevention, type AgentWorkPowerHold } from '../Services/AgentWorkSleepPrevention';
import { LazySleepPreventionHold } from '../Services/LazySleepPreventionHold';
import { SettledAgentWorkCleanup, type SettledRunActivity } from '../Services/SettledAgentWorkCleanup';
import { AgentJobRemoteLinkRepository } from '../Services/remoteJobs/AgentJobRemoteLinkRepository';
import type { RemoteMacLink, RemoteMacLinkSource } from '../Services/remoteJobs/RemoteMacLink';
import { RemoteJobInbox } from '../Services/remoteJobs/RemoteJobInbox';
import { RemoteJobInboxProcessor } from '../Services/remoteJobs/RemoteJobInboxProcessor';
import { RemoteJobInboxRepository } from '../Services/remoteJobs/RemoteJobInboxRepository';
import { RemoteJobMirror } from '../Services/remoteJobs/RemoteJobMirror';
import type { RemoteJobServiceProvider } from '../Services/remoteJobs/RemoteJobServiceProvider';

export class AgentJobServiceProvider {
  readonly jobs: AgentJobRepository;
  readonly children: AgentJobChildrenQuery;
  readonly messaging: AgentJobMessagingRepository;
  readonly reviewItems: AgentJobReviewItemRepository;
  readonly reviewGate: ReviewObligationGate;
  readonly runtime: JobRuntimeRegistry;
  readonly service: AgentJobService;
  readonly states: AgentStateService;
  readonly workSleepPrevention: AgentWorkSleepPrevention;
  readonly settledWorkCleanup: SettledAgentWorkCleanup;
  readonly fleet: AgentFleetProjectionService;
  readonly activity: AgentTaskActivityProjector;
  readonly stranded: StrandedManagerScheduler;
  readonly completionAcknowledgements: CompletionAcknowledgementService;
  readonly delivery: JobCompletionDelivery;
  readonly wrapUp: JobWrapUpService;
  readonly stops: JobStopService;
  readonly remoteJobLinks: AgentJobRemoteLinkRepository;
  readonly remoteJobProcessor: RemoteJobInboxProcessor;
  remoteJobInbox?: RemoteJobInbox;
  remoteJobMirror?: RemoteJobMirror;
  remoteJobService?: RemoteJobServiceProvider;
  private remoteMacLinkSource?: RemoteMacLinkSource;
  readonly custody: JobCustodyService;
  readonly custodyCallerVerifier: CustodyCallerVerifier;
  readonly custodyLineage: JobTaskCustodyLineage;
  private remoteJobsStart?: Promise<void>;
  private remoteJobsRefresh?: Promise<void>;

  constructor(runActivity: RunActivityReader & SettledRunActivity = RunActivity, powerHold: AgentWorkPowerHold = new LazySleepPreventionHold()) {
    const connection = new DesktopPostgresConnection(postgresClient);
    this.jobs = new AgentJobRepository(connection);
    this.children = new AgentJobChildrenQuery(connection);
    this.messaging = new AgentJobMessagingRepository(connection);
    this.remoteJobLinks = new AgentJobRemoteLinkRepository();
    this.reviewItems = new AgentJobReviewItemRepository(connection);
    this.reviewGate = new ReviewObligationGate(this.reviewItems);
    const clock = new SystemClock();
    this.runtime = new JobRuntimeRegistry();
    this.states = new AgentStateService(this.jobs, this.runtime, Date.now, new AgentJobMutationQueue(), new AgentJobFailureLogger({ error: message => Logging.background.error(message) }));
    this.workSleepPrevention = new AgentWorkSleepPrevention(this.states, powerHold);
    this.settledWorkCleanup = new SettledAgentWorkCleanup(this.states, runActivity, this.runtime);
    this.activity = new AgentTaskActivityProjector(runActivity);
    const titles = new ConversationTitleRepository(connection);
    const strandedEpisodes = new StrandedEpisodeRepository(connection);
    this.fleet = new AgentFleetProjectionService(this.states, this.messaging, titles, Date.now, strandedEpisodes, this.activity, this.reviewItems, this.remoteJobLinks);
    this.stranded = new StrandedManagerScheduler(this.fleet, new StrandedManagerDetector(Date.now, new RunActivityManagerActivitySource(runActivity)),
      strandedEpisodes, new StrandedManagerAlertService(completionInboxStore));
    const recovery = new JobRecoveryService(this.jobs);
    const taskLocator = new JobTaskLocator(this.jobs, this.runtime, recovery);
    const custodyRepository = new AgentJobCustodyRepository(postgresClient);
    const conversations = new GraphRegistryTopLevelConversationRegistry();
    const ownerPresence = new GraphRegistryOwnerPresence({ get: threadId => GraphRegistry.get(threadId) ?? undefined });
    const liveness = new MainCustodyOwnerLiveness(taskLocator, { isTerminal: status => ['completed','blocked','error','stopped','lost'].includes(status) },
      { matches: async owner => ownerPresence.matches(owner) }, new MainStrandedOwnerDetector(taskLocator, this.jobs));
    this.custodyLineage = new JobTaskCustodyLineage(this.jobs, taskLocator, custodyRepository);
    const custodyPolicy = new JobCustodyAuthorityPolicy(liveness, this.custodyLineage, new TopLevelHumanSessionAuthorityRule(conversations));
    this.custody = new JobCustodyService(custodyRepository, custodyPolicy, new NoopCustodyChangeNotifier(), clock);
    this.custodyCallerVerifier = new CustodyCallerVerifier(taskLocator, conversations);
    this.stops = new JobStopService(this.states, this.runtime, clock, taskLocator);
    const messages: JobWrapUpMessageSender = { send: async(input) => { const { sendJobMessage } = await import('../../tools/agents/send_job_message'); return sendJobMessage(input); } };
    this.wrapUp = new JobWrapUpService(this.stops, messages);
    this.messaging.onMessagesDelivered((ids, threadId) => this.wrapUp.messagesConsumed(ids, threadId));
    this.service = new AgentJobService(this.jobs, this.runtime, recovery, clock, new JobIdGenerator(clock), taskLocator, this.states, this.stops, this.wrapUp);
    this.completionAcknowledgements = new CompletionAcknowledgementService(this.service, strandedEpisodes, completionInboxStore);
    this.delivery = new JobCompletionDelivery(this.service);
    this.remoteJobProcessor = new RemoteJobInboxProcessor();
  }

  /** Injected by the desktop main-process composition root; resolves the live registry on every use. */
  setRemoteMacLinkSource(linkSource: RemoteMacLinkSource): void {
    this.remoteMacLinkSource = linkSource;
  }

  /** Returns the current link rather than capturing the registry's startup loopback stub. */
  remoteMacLink(): RemoteMacLink {
    if (!this.remoteMacLinkSource) throw new Error('Mac Link is unavailable in this process; inject it from the desktop main process.');
    return typeof this.remoteMacLinkSource === 'function' ? this.remoteMacLinkSource() : this.remoteMacLinkSource;
  }

  /** Starts the one durable jobs-channel receiver after desktop storage is ready. */
  startRemoteJobs(): Promise<void> {
    if (!this.remoteJobsStart) {
      const started = this.startRemoteJobsOnce();
      const tracked = started.catch(error => {
        if (this.remoteJobsStart === tracked) this.remoteJobsStart = undefined;
        throw error;
      });
      this.remoteJobsStart = tracked;
    }
    return this.remoteJobsStart.then(() => {
      if (!this.remoteJobsRefresh) {
        const refreshing = this.refreshRemoteJobLinkBindings();
        const tracked = refreshing.finally(() => {
          if (this.remoteJobsRefresh === tracked) this.remoteJobsRefresh = undefined;
        });
        this.remoteJobsRefresh = tracked;
      }
      return this.remoteJobsRefresh;
    });
  }

  private async startRemoteJobsOnce(): Promise<void> {
    const [
      { RemoteJobServiceProvider },
      { HiddenTaskRemoteLaunchAdapter },
      { SpawnAgentRemoteLaunchDelegate },
      { SpawnAgentWorker },
      { LocalSendJobMessageRouter },
      { agentCompletionProvider },
      { agentDefinitionService },
    ] = await Promise.all([
      import('../Services/remoteJobs/RemoteJobServiceProvider'),
      import('../Services/remoteJobs/HiddenTaskRemoteLaunchAdapter'),
      import('../Services/remoteJobs/SpawnAgentRemoteLaunchDelegate'),
      import('../../tools/agents/spawn_agent'),
      import('../Services/remoteJobs/LocalSendJobMessageRouter'),
      import('./AgentCompletionServiceProvider'),
      import('../../services/AgentDefinitionService'),
    ]);
    const link = () => this.remoteMacLink();
    if (!this.remoteJobMirror) {
      const inbox = new RemoteJobInbox(new RemoteJobInboxRepository(), link);
      this.remoteJobMirror = new RemoteJobMirror({
        link,
        inbox,
        processor: this.remoteJobProcessor,
        links: this.remoteJobLinks,
        jobs: this.service,
        states: this.states,
        messaging: this.messaging,
        delivery: this.delivery,
        runtime: this.runtime,
        stops: this.stops,
      });
      this.remoteJobInbox = inbox;
    }
    if (!this.remoteJobService) {
      this.remoteJobService = new RemoteJobServiceProvider({
        jobs: this.service,
        links: this.remoteJobLinks,
        processor: this.remoteJobProcessor,
        states: this.states,
        wrapUp: this.wrapUp,
        delivery: this.delivery,
        recovery: agentCompletionProvider.recovery,
        launcher: new HiddenTaskRemoteLaunchAdapter(new SpawnAgentRemoteLaunchDelegate({ create: () => new SpawnAgentWorker() })),
        messages: new LocalSendJobMessageRouter(),
        agentResolver: agentDefinitionService,
        link,
        cascades: this.jobs,
        checkins: this.messaging,
      });
    }
  }

  private async refreshRemoteJobLinkBindings(): Promise<void> {
    // Epic A currently exposes no registry-install event; each startup/use
    // resolves the current link and rebinds the receiver/listeners when it changed.
    await this.remoteJobService?.start();
    await this.remoteJobMirror?.start();
  }
}

export const agentJobProvider = new AgentJobServiceProvider();
