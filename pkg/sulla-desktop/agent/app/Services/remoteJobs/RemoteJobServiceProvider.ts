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
import { RemoteJobInbox } from './RemoteJobInbox';
import { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import { RemoteJobPeerLifecycleObserver } from './RemoteJobPeerLifecycleObserver';
import { RemoteJobStateForwarder } from './RemoteJobStateForwarder';
import { RemoteJobStopHandler } from './RemoteJobStopHandler';
import { RemoteParentCompletionRouter } from './RemoteParentCompletionRouter';
import type { RemoteAgentResolver, RemoteJobMessageRouter, RemoteTaskLaunchAdapter } from './RemoteJobExecutor';

export interface RemoteJobServiceDependencies {
  jobs: Pick<AgentJobService, 'createJob' | 'getJob' | 'stopJobTask' | 'stopJobCascade' | 'markTaskCompletionDelivered'>;
  links?: Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer' | 'setLinkState'>;
  executorRepository?: RemoteJobExecutorRepositoryPort;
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

/** Production composition root for the executor inbox, state/check-in/completion forwards and revoke stops. */
export class RemoteJobServiceProvider {
  readonly links: Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'findByLocalTask' | 'listForPeer' | 'setLinkState'>;
  readonly sender: RemoteJobEnvelopeSender;
  readonly executor: RemoteJobExecutor;
  readonly remoteCompletions: RemoteParentCompletionRouter;
  private readonly processor: RemoteJobInboxProcessor;
  private readonly inbox: RemoteJobInbox;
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
    this.links = dependencies.links ?? new AgentJobRemoteLinkRepository();
    const executorRepository = dependencies.executorRepository ?? new RemoteJobExecutorRepository();
    this.executorRepository = executorRepository;
    this.sender = new RemoteJobEnvelopeSender(link);
    const stops = new RemoteJobStopHandler(
      dependencies.jobs,
      this.links,
      executorRepository,
      dependencies.wrapUp,
      this.sender,
      now,
      peerDeviceId => (typeof link === 'function' ? link() : link).peer(peerDeviceId)?.name ?? peerDeviceId,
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
    );
    const completionForwarder = new RemoteCompletionForwarder(this.links, this.sender, {
      markTaskCompletionDelivered: (jobId, taskIndex) => dependencies.jobs.markTaskCompletionDelivered(jobId, taskIndex),
    }, undefined, now);
    this.remoteCompletions = new RemoteParentCompletionRouter(completionForwarder);
    this.processor = new RemoteJobInboxProcessor();
    this.inbox = new RemoteJobInbox(undefined, link, now);
    this.states = new RemoteJobStateForwarder(this.links, this.sender, undefined, now);
    this.peers = new RemoteJobPeerLifecycleObserver(this.links, stops, link);
  }

  async start(): Promise<void> {
    if (this.started) return;
    const link = typeof this.link === 'function' ? this.link() : this.link;
    for (const peerDeviceId of await this.executorRepository.executorPeerDeviceIds()) {
      if (link.peer(peerDeviceId)) continue;
      await this.links.setLinkState(peerDeviceId, 'down');
      await this.stops.peerRevoked(peerDeviceId);
    }
    this.dependencies.delivery.registerRemoteParentRouter(this.remoteCompletions);
    this.dependencies.recovery.registerPendingCompletionSink(this.remoteCompletions);
    this.executor.start(this.processor);
    this.states.start(this.dependencies.states);
    this.peers.start();
    this.inbox.start(this.processor);
    this.started = true;
  }

  stop(): void {
    if (!this.started) return;
    this.inbox.stop();
    this.processor.stop();
    this.executor.stop();
    this.states.stop();
    this.peers.stop();
    this.started = false;
  }
}
