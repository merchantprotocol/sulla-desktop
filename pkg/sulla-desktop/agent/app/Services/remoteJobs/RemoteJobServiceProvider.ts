// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkRegistry } from '../../../../main/macLink/MacLinkRegistry';
import type { AgentJobService } from '../AgentJobService';
import type { AgentStateService } from '../AgentStateService';
import type { AgentCompletionRecoveryService } from '../AgentCompletionRecoveryService';
import type { JobWrapUpService } from '../JobWrapUpService';
import type { JobCompletionDelivery } from '../../../tools/agents/jobDelivery';
import { AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import { RemoteCompletionForwarder } from './RemoteCompletionForwarder';
import { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteJobExecutor } from './RemoteJobExecutor';
import { RemoteJobExecutorRepository, type RemoteJobExecutorRepositoryPort } from './RemoteJobExecutorRepository';
import type { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import { RemoteJobPeerLifecycleObserver } from './RemoteJobPeerLifecycleObserver';
import { RemoteJobPeerAuthorization } from './RemoteJobPeerAuthorization';
import { RemoteJobStateForwarder } from './RemoteJobStateForwarder';
import { RemoteJobStopHandler } from './RemoteJobStopHandler';
import { RemoteParentCompletionRouter } from './RemoteParentCompletionRouter';
import type { RemoteAgentResolver, RemoteJobMessageRouter, RemoteTaskLaunchAdapter } from './RemoteJobExecutor';

export interface RemoteJobServiceDependencies {
  jobs: Pick<AgentJobService, 'createJob' | 'getJob' | 'updateJobTask' | 'claimQueuedRemoteTaskLaunch' | 'ensureTaskAbortSignal'
    | 'failJob' | 'stopJobTask' | 'stopJobCascade' | 'markTaskCompletionDelivered'>;
  links?: Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer' | 'setLinkState'>;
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
  readonly links: Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer' | 'setLinkState'>;
  readonly sender: RemoteJobEnvelopeSender;
  readonly executor: RemoteJobExecutor;
  readonly remoteCompletions: RemoteParentCompletionRouter;
  private readonly processor: RemoteJobInboxProcessor;
  private readonly states: RemoteJobStateForwarder;
  private readonly peers: RemoteJobPeerLifecycleObserver;
  private readonly link: MacLink | (() => MacLink);
  private readonly executorRepository: RemoteJobExecutorRepositoryPort;
  private readonly stops: RemoteJobStopHandler;
  private started = false;

  constructor(private readonly dependencies: RemoteJobServiceDependencies) {
    const link = dependencies.link ?? (() => MacLinkRegistry.instance());
    this.link = link;
    const now = dependencies.now ?? Date.now;
    const authorization = new RemoteJobPeerAuthorization(link);
    this.links = dependencies.links ?? new AgentJobRemoteLinkRepository();
    const executorRepository = dependencies.executorRepository ?? new RemoteJobExecutorRepository();
    this.executorRepository = executorRepository;
    this.processor = dependencies.processor;
    this.sender = new RemoteJobEnvelopeSender(link);
    const stops = new RemoteJobStopHandler(
      dependencies.jobs,
      this.links,
      dependencies.wrapUp,
      this.sender,
      now,
      binding => authorization.isCurrent(binding),
    );
    this.stops = stops;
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
      peerDeviceId => (typeof link === 'function' ? link() : link).peer(peerDeviceId)?.name ?? peerDeviceId,
      peerDeviceId => (typeof link === 'function' ? link() : link).peer(peerDeviceId) !== undefined,
      binding => authorization.isCurrent(binding),
    );
    const completionForwarder = new RemoteCompletionForwarder(this.links, this.sender, {
      markTaskCompletionDelivered: (jobId, taskIndex) => dependencies.jobs.markTaskCompletionDelivered(jobId, taskIndex),
    }, undefined, now);
    this.remoteCompletions = new RemoteParentCompletionRouter(completionForwarder);
    this.states = new RemoteJobStateForwarder(this.links, this.sender, undefined, now);
    this.peers = new RemoteJobPeerLifecycleObserver(this.links, stops, link);
  }

  async start(): Promise<void> {
    if (this.started) return;
    const link = typeof this.link === 'function' ? this.link() : this.link;
    for (const peerDeviceId of await this.executorRepository.executorPeerDeviceIds()) {
      const peer = link.peer(peerDeviceId);
      if (!peer) {
        await this.links.setLinkState(peerDeviceId, 'down');
        await this.stops.peerRevoked(peerDeviceId);
        continue;
      }
      await this.stops.revokeStaleBindings(peerDeviceId);
      await this.links.setLinkState(peerDeviceId, peer.online && peer.route !== 'offline' ? peer.route : 'down');
    }
    this.dependencies.delivery.registerRemoteParentRouter(this.remoteCompletions);
    this.dependencies.recovery.registerPendingCompletionSink(this.remoteCompletions);
    this.executor.start(this.processor);
    this.states.start(this.dependencies.states);
    this.peers.start();
    this.started = true;
  }

  stop(): void {
    if (!this.started) return;
    this.executor.stop();
    this.states.stop();
    this.peers.stop();
    this.started = false;
  }
}
