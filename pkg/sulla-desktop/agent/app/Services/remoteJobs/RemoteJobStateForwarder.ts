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
        if (grantWithdrawn) {
          await this.sender.sendTerminalNotice(link.peerDeviceId, 'job.rejected', {
            v: 1,
            requestId: link.requestId,
            code: 'not_granted',
            message: (stateReason || 'This device withdrew its grant for the remote job.').slice(0, 400),
          }, { id: stateId });
        } else {
          await this.sender.sendReply(link.peerDeviceId, 'job.state', {
            v: 1,
            remoteJobId: next.jobId,
            taskIndex,
            status: task.status,
            lifecycleStatus: next.status,
            ...(task.wakeAt !== undefined ? { wakeAt: new Date(task.wakeAt).toISOString() } : {}),
            ...(task.waitReason ? { waitReason: task.waitReason } : {}),
            ...(stateReason ? { stateReason } : {}),
            at,
          }, { id: stateId });
        }
      } catch (error) {
        console.warn(`[RemoteJobStateForwarder] terminal/state send failed for ${ next.jobId }#${ taskIndex }:`, error);
      }
      if (!grantWithdrawn && task.status === 'stopped' && oldTask?.status !== 'stopped') {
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
    const stoppedBy = task.stoppedBy ?? job.stoppedBy;
    const component = stoppedBy && typeof stoppedBy === 'object' && 'system' in stoppedBy ? stoppedBy.system : '';
    if (component === 'peer-grant-revoked') {
      const stateReason = (task as AgentJob['tasks'][number] & { stateReason?: string }).stateReason;
      await this.sender.sendTerminalNotice(link.peerDeviceId, 'job.rejected', {
        v: 1,
        requestId: link.requestId,
        code: 'not_granted',
        message: (stateReason || job.stopReason || 'This device withdrew its grant for the remote job.').slice(0, 400),
      }, {
        id: this.ids.create(`${ job.jobId }:${ taskIndex }:sync-grant-revoked:${ at }`),
      });
      return;
    }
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
    if (task.status === 'stopped') await this.sendStopReceipt(job, taskIndex, stoppedBy, link);
  }

  private async sendStopReceipt(job: AgentJob, taskIndex: number, stoppedBy: AgentJob['stoppedBy'] | AgentJob['tasks'][number]['stoppedBy'], link: AgentJobRemoteLink): Promise<void> {
    const component = stoppedBy && typeof stoppedBy === 'object' && 'system' in stoppedBy ? stoppedBy.system : '';
    // Full peer revocation closes the link; grant withdrawal is reported as a not_granted rejection in forward().
    if (component === 'peer-revoked' || component === 'peer-grant-revoked') return;
    if (component.startsWith('remote-job-stop:')) return;
    const wrapUp = component.startsWith('remote-wrap-up:');
    const stoppedAt = job.tasks[taskIndex].finishedAt ?? this.now();
    const receivedAt = this.now();
    const requestStopId = wrapUp ? component.split(':').slice(2).join(':') : undefined;
    const stopId = requestStopId || this.ids.create(`local-stop:${ job.jobId }:${ taskIndex }:${ stoppedAt }`);
    await this.sender.sendTerminalNotice(link.peerDeviceId, 'job.stopped', {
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
