// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../../tools/agents/jobRegistry';
import type { AgentStateService } from '../AgentStateService';
import type { AgentJobRemoteLink, AgentJobRemoteLinkRepository } from '../../Repositories/AgentJobRemoteLinkRepository';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import type { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteParentThreadId } from './RemoteParentThreadId';

/** Observes durable executor-job transitions and mirrors state/stop receipts to the remote parent. */
export class RemoteJobStateForwarder {
  private unsubscribe?: () => void;
  private readonly parents = new RemoteParentThreadId();

  constructor(
    private readonly links: Pick<AgentJobRemoteLinkRepository, 'findByLocalTask'>,
    private readonly sender: RemoteJobEnvelopeSender,
    private readonly ids: RemoteJobEnvelopeId = new RemoteJobEnvelopeId(),
    private readonly now: () => number = Date.now,
  ) {}

  start(states: Pick<AgentStateService, 'onJobChange'>): void {
    if (this.unsubscribe) return;
    this.unsubscribe = states.onJobChange((previous, next) => {
      void this.forward(previous, next).catch(error => console.warn('[RemoteJobStateForwarder] transition send failed:', error));
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  async forward(previous: AgentJob, next: AgentJob): Promise<void> {
    const parent = this.parents.parse(next.parentThreadId);
    if (next.parentChannel !== 'remote' || !parent) return;
    for (let taskIndex = 0; taskIndex < next.tasks.length; taskIndex++) {
      const task = next.tasks[taskIndex];
      const oldTask = previous.tasks[taskIndex];
      if (oldTask?.status === task.status && previous.status === next.status) continue;
      const link = await this.links.findByLocalTask(next.jobId, taskIndex);
      if (!link || link.role !== 'executor' || link.peerDeviceId !== parent.deviceId) continue;
      const at = new Date(this.now()).toISOString();
      const stoppedBy = task.stoppedBy ?? next.stoppedBy;
      const component = stoppedBy && typeof stoppedBy === 'object' && 'system' in stoppedBy ? stoppedBy.system : '';
      const grantWithdrawn = component === 'peer-grant-revoked';
      const taskStateReason = (task as AgentJob['tasks'][number] & { stateReason?: string }).stateReason;
      const stateReason = grantWithdrawn ? next.stopReason ?? task.stopReason : taskStateReason;
      const stateId = this.ids.create(`${ next.jobId }:${ taskIndex }:state:${ task.status }:${ next.status }:${ at }`);
      try {
        await this.sender.sendReply(link.peerDeviceId, 'job.state', {
          v: 1,
          remoteJobId: next.jobId,
          taskIndex,
          status: grantWithdrawn ? 'lost' : task.status,
          lifecycleStatus: grantWithdrawn ? 'lost' : next.status,
          ...(task.wakeAt !== undefined ? { wakeAt: new Date(task.wakeAt).toISOString() } : {}),
          ...(task.waitReason ? { waitReason: task.waitReason } : {}),
          ...(stateReason ? { stateReason } : {}),
          at,
        }, { id: stateId });
      } catch (error) {
        console.warn(`[RemoteJobStateForwarder] job.state send failed for ${ next.jobId }#${ taskIndex }:`, error);
      }
      if (task.status === 'stopped' && oldTask?.status !== 'stopped') {
        await this.sendStopReceipt(next, taskIndex, stoppedBy, link);
      }
    }
  }

  /** Replays terminal executor state with a stable timestamp and envelope id after a parent sync. */
  async replayTerminal(job: AgentJob, taskIndex: number, link: AgentJobRemoteLink): Promise<void> {
    const parent = this.parents.parse(job.parentThreadId);
    const task = job.tasks[taskIndex];
    if (job.parentChannel !== 'remote' || !parent || parent.deviceId !== link.peerDeviceId || !task ||
      !['completed', 'blocked', 'error', 'stopped', 'lost'].includes(task.status)) return;
    const atMs = task.finishedAt ?? job.finishedAt ?? task.lastActivityAt ?? job.createdAt;
    const at = new Date(atMs).toISOString();
    const body = {
      v: 1 as const,
      remoteJobId: job.jobId,
      taskIndex,
      status: task.status,
      lifecycleStatus: job.status,
      ...(task.wakeAt !== undefined ? { wakeAt: new Date(task.wakeAt).toISOString() } : {}),
      ...(task.waitReason ? { waitReason: task.waitReason } : {}),
      ...(task.stateReason ? { stateReason: task.stateReason } : {}),
      at,
    };
    await this.sender.sendReply(link.peerDeviceId, 'job.state', body, {
      id: this.ids.create(`${ job.jobId }:${ taskIndex }:sync-state:${ task.status }:${ job.status }:${ at }`),
    });
    if (task.status === 'stopped') await this.sendStopReceipt(job, taskIndex, task.stoppedBy ?? job.stoppedBy, link);
  }

  private async sendStopReceipt(job: AgentJob, taskIndex: number, stoppedBy: AgentJob['stoppedBy'] | AgentJob['tasks'][number]['stoppedBy'], link: AgentJobRemoteLink): Promise<void> {
    const component = stoppedBy && typeof stoppedBy === 'object' && 'system' in stoppedBy ? stoppedBy.system : '';
    // Revocation closes the link before local stop completes, so no authorized receipt can be sent.
    // The parent mirror's peer-revoked handler marks the task lost and delivers its terminal wake instead.
    if (component === 'peer-revoked' || component === 'peer-grant-revoked') return;
    if (component.startsWith('remote-job-stop:')) return;
    const wrapUp = component.startsWith('remote-wrap-up:');
    const stoppedAt = job.tasks[taskIndex].finishedAt ?? this.now();
    const receivedAt = this.now();
    const requestStopId = wrapUp ? component.split(':').slice(2).join(':') : undefined;
    const stopId = requestStopId || this.ids.create(`local-stop:${ job.jobId }:${ taskIndex }:${ stoppedAt }`);
    await this.sender.sendReply(link.peerDeviceId, 'job.stopped', {
      v: 1,
      stopId,
      requestId: link.requestId,
      remoteJobId: job.jobId,
      taskIndex,
      receivedAt: new Date(receivedAt).toISOString(),
      stoppedAt: new Date(stoppedAt).toISOString(),
      partial: job.tasks[taskIndex].returnedAt !== undefined || job.tasks[taskIndex].result !== undefined || Boolean(job.tasks[taskIndex].completion),
    }, { id: this.ids.create(`${ job.jobId }:${ taskIndex }:stopped:${ stopId }`), urgent: true });
  }
}
