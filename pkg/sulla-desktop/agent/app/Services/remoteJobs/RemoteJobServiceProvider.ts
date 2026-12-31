// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkPort } from './MacLinkPort';
import type { AgentJobService } from '../AgentJobService';
import type { AgentStateService } from '../AgentStateService';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import type { AgentJobCheckinReceipt, AgentJobTaskTarget } from '../../../database/models/AgentJobMessagingModel';
import type { AgentJobMessagingRepository } from '../../Repositories/AgentJobMessagingRepository';
import type { AgentCompletionRecoveryService } from '../AgentCompletionRecoveryService';
import type { JobWrapUpService } from '../JobWrapUpService';
import type { JobCompletionDelivery } from '../../../tools/agents/jobDelivery';
import { AgentJobRemoteLinkRepository } from '../../Repositories/AgentJobRemoteLinkRepository';
import { RemoteCompletionForwarder } from './RemoteCompletionForwarder';
import { RemoteCheckinForwarder } from './RemoteCheckinForwarder';
import { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteJobExecutor } from './RemoteJobExecutor';
import { RemoteJobExecutorRepository, type RemoteJobExecutorRepositoryPort } from '../../Repositories/RemoteJobExecutorRepository';
import type { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import { RemoteJobPeerLifecycleObserver } from './RemoteJobPeerLifecycleObserver';
import { RemoteJobPeerAuthorization } from './RemoteJobPeerAuthorization';
import { RemoteJobPeerGrant } from './RemoteJobPeerGrant';
import { RemoteJobStateForwarder } from './RemoteJobStateForwarder';
import { RemoteJobStopHandler } from './RemoteJobStopHandler';
import { RemoteParentCompletionRouter } from './RemoteParentCompletionRouter';
import type { RemoteAgentResolver, RemoteJobMessageRouter, RemoteTaskLaunchAdapter } from './RemoteJobExecutor';

export interface RemoteJobServiceDependencies {
  jobs: Pick<AgentJobService, 'createJob' | 'getJob' | 'updateJobTask' | 'claimQueuedRemoteTaskLaunch' | 'ensureTaskAbortSignal'
    | 'failJob' | 'stopJobTask' | 'stopJobCascade' | 'markTaskCompletionDelivered'>;
  links?: Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer' | 'setLinkState' | 'recordCheckin'>;
  cascades?: { cascadeJobs(jobId: string): Promise<AgentJob[]> };
  checkins?: Pick<AgentJobMessagingRepository, 'checkinsForTask'>;
  executorRepository?: RemoteJobExecutorRepositoryPort;
  processor: RemoteJobInboxProcessor;
  states: Pick<AgentStateService, 'onJobChange'>;
  wrapUp: Pick<JobWrapUpService, 'request'>;
  delivery: Pick<JobCompletionDelivery, 'registerRemoteParentRouter'>;
  recovery: Pick<AgentCompletionRecoveryService, 'registerPendingCompletionSink'>;
  launcher: RemoteTaskLaunchAdapter;
  messages: RemoteJobMessageRouter;
  agentResolver: RemoteAgentResolver;
  link?: MacLink | (() => MacLink);
  now?: () => number;
}

/** Executor-side composition root attached to the single shared jobs inbox/processor. */
export class RemoteJobServiceProvider {
  readonly links: Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer' | 'setLinkState' | 'recordCheckin'>;
  readonly sender: RemoteJobEnvelopeSender;
  readonly executor: RemoteJobExecutor;
  readonly remoteCompletions: RemoteParentCompletionRouter;
  private readonly processor: RemoteJobInboxProcessor;
  private readonly states: RemoteJobStateForwarder;
  private readonly peers: RemoteJobPeerLifecycleObserver;
  private readonly peerGrant: RemoteJobPeerGrant;
  private readonly link: MacLink | (() => MacLink);
  private readonly executorRepository: RemoteJobExecutorRepositoryPort;
  private readonly stops: RemoteJobStopHandler;
  private readonly checkinForwarder: RemoteCheckinForwarder;
  private activeLink?: MacLink;
  private started = false;

  constructor(private readonly dependencies: RemoteJobServiceDependencies) {
    const link = dependencies.link ?? (() => MacLinkPort.instance());
    this.link = link;
    const now = dependencies.now ?? Date.now;
    const authorization = new RemoteJobPeerAuthorization(link);
    const peerGrant = new RemoteJobPeerGrant(link);
    this.peerGrant = peerGrant;
    this.links = dependencies.links ?? new AgentJobRemoteLinkRepository();
    const executorRepository = dependencies.executorRepository ?? new RemoteJobExecutorRepository();
    this.executorRepository = executorRepository;
    this.processor = dependencies.processor;
    this.sender = new RemoteJobEnvelopeSender(link);
    const peerName = (peerDeviceId: string): string => (typeof link === 'function' ? link() : link).peer(peerDeviceId)?.name ?? peerDeviceId;
    const stops = new RemoteJobStopHandler(
      dependencies.jobs,
      this.links,
      dependencies.wrapUp,
      this.sender,
      now,
      binding => authorization.isCurrent(binding),
      dependencies.cascades,
      peerGrant,
      peerName,
    );
    this.stops = stops;
    this.checkinForwarder = new RemoteCheckinForwarder(this.links, this.sender);
    const completionForwarder = new RemoteCompletionForwarder(this.links, this.sender, {
      markTaskCompletionDelivered: (jobId, taskIndex) => dependencies.jobs.markTaskCompletionDelivered(jobId, taskIndex),
    });
    this.remoteCompletions = new RemoteParentCompletionRouter(completionForwarder);
    this.states = new RemoteJobStateForwarder(this.links, this.sender, undefined, now);
    this.executor = new RemoteJobExecutor(
      dependencies.jobs,
      this.links,
      executorRepository,
      dependencies.launcher,
      dependencies.messages,
      stops,
      this.sender,
      dependencies.agentResolver,
      now,
      peerName,
      peerDeviceId => (typeof link === 'function' ? link() : link).peer(peerDeviceId) !== undefined,
      binding => authorization.isCurrent(binding),
      {
        replayTerminal: async(job, taskIndex, remoteLink) => {
          await this.states.replayTerminal(job, taskIndex, remoteLink);
          const task = job.tasks[taskIndex];
          if (task?.returnedAt || task?.completion || job.results[taskIndex]) {
            await completionForwarder.forward(job, taskIndex, job.results[taskIndex], job.error);
          }
        },
      },
      undefined,
      peerGrant,
    );
    this.peers = new RemoteJobPeerLifecycleObserver(this.links, stops, link, peerGrant);
  }

  async start(): Promise<void> {
    const link = typeof this.link === 'function' ? this.link() : this.link;
    const linkChanged = this.activeLink !== link;
    if (!this.started) {
      this.dependencies.delivery.registerRemoteParentRouter(this.remoteCompletions);
      this.dependencies.recovery.registerPendingCompletionSink(this.remoteCompletions);
      this.executor.start(this.processor);
      this.states.start(this.dependencies.states);
      this.started = true;
    }
    this.peers.start();
    if (!linkChanged) return;
    const peerDeviceIds = await this.executorRepository.executorPeerDeviceIds();
    for (const peerDeviceId of peerDeviceIds) {
      const peer = link.peer(peerDeviceId);
      if (!peer) {
        await this.links.setLinkState(peerDeviceId, 'down');
        await this.stops.peerRevoked(peerDeviceId);
        continue;
      }
      await this.stops.revokeStaleBindings(peerDeviceId);
      await this.links.setLinkState(peerDeviceId, peer.online && peer.route !== 'offline' ? peer.route : 'down');
      if (!this.peerGrant.allowsJobs(peerDeviceId)) await this.stops.peerGrantRevoked(peerDeviceId);
    }
    await this.sweepCheckins(peerDeviceIds);
    this.activeLink = link;
  }

  stop(): void {
    if (!this.started) return;
    this.executor.stop();
    this.states.stop();
    this.peers.stop();
    this.started = false;
    this.activeLink = undefined;
  }

  private async sweepCheckins(peerDeviceIds: readonly string[]): Promise<void> {
    if (!this.dependencies.checkins) return;
    for (const peerDeviceId of peerDeviceIds) {
      let links;
      try { links = await this.links.listForPeer(peerDeviceId) }
      catch { console.warn('[RemoteJobServiceProvider] check-in replay skipped because remote-link storage is unavailable.'); continue; }
      for (const link of links) {
        if (link.role !== 'executor') continue;
        const job = await this.dependencies.jobs.getJob(link.localJobId).catch(() => undefined);
        const task = job?.tasks[link.localTaskIndex];
        if (!job || !task || job.parentChannel !== 'remote' || !job.parentThreadId) continue;
        let checkins;
        try { checkins = await this.dependencies.checkins.checkinsForTask(job.jobId, link.localTaskIndex) }
        catch { console.warn('[RemoteJobServiceProvider] check-in replay skipped because progress storage is unavailable.'); continue; }
        const target: AgentJobTaskTarget = {
          jobId: job.jobId,
          taskIndex: link.localTaskIndex,
          jobStatus: job.status,
          taskStatus: task.status,
          threadId: task.threadId,
          parentChannel: job.parentChannel,
          parentThreadId: job.parentThreadId,
          label: task.label,
          agentId: task.agentId,
        };
        const latest = link.lastCheckinAt ? Date.parse(link.lastCheckinAt) : Number.NEGATIVE_INFINITY;
        for (const checkin of checkins) {
          if (checkin.createdAt < latest) continue;
          const receipt: AgentJobCheckinReceipt = { target, checkin, blockersChanged: false };
          try { await this.checkinForwarder.forwardSafely(receipt) }
          catch (error) {
            const code = typeof error === 'object' && error && 'code' in error && typeof error.code === 'string' ? error.code : 'forward_failed';
            console.warn(`[RemoteJobServiceProvider] check-in replay failed (${ code }).`);
          }
        }
      }
    }
  }
}
