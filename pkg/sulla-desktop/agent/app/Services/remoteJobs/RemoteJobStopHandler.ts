// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobRemoteLink, AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import type { AgentJobService } from '../AgentJobService';
import type { JobWrapUpService } from '../JobWrapUpService';
import type { RemoteJobInboxRecord } from './RemoteJobInboxRepository';
import type { RemoteJobStopBody, RemoteJobStoppedBody } from './RemoteJobProtocol';
import { RemoteJobProtocol } from './RemoteJobProtocol';
import type { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import type { RemoteJobExecutorRepositoryPort } from './RemoteJobExecutorRepository';
import { RemoteJobPrincipal } from './RemoteJobPrincipal';
import { RemoteParentThreadId } from './RemoteParentThreadId';

type RemoteStopJobStore = Pick<AgentJobService, 'getJob' | 'stopJobTask' | 'stopJobCascade'>;
type RemoteStopLinkStore = Pick<AgentJobRemoteLinkRepository, 'create' | 'findByRequest' | 'listForPeer'>;

/** Authorizes executor stops at the parent-device link before invoking the existing local stop/wrap-up services. */
export class RemoteJobStopHandler {
  private readonly ids = new RemoteJobEnvelopeId();
  private readonly parents = new RemoteParentThreadId();

  constructor(
    private readonly jobs: RemoteStopJobStore,
    private readonly links: RemoteStopLinkStore,
    private readonly repository: RemoteJobExecutorRepositoryPort,
    private readonly wrapUp: Pick<JobWrapUpService, 'request'>,
    private readonly sender: RemoteJobEnvelopeSender,
    private readonly now: () => number = Date.now,
    private readonly peerName: (deviceId: string) => string = deviceId => deviceId,
  ) {}

  async handle(record: RemoteJobInboxRecord): Promise<void> {
    if (!RemoteJobProtocol.validate(record.type, record.body)) return;
    const body = record.body as RemoteJobStopBody;
    if (body.parentDeviceId && body.parentDeviceId !== record.peerDeviceId) {
      console.warn('[RemoteJobStopHandler] dropped stop whose parent device did not match its authenticated sender.');
      return;
    }
    const link = await this.resolveLink(record.peerDeviceId, body);
    const parent = this.parents.parse(link?.parentThreadId);
    if (!link && body.requestId) {
      // The durable inbox row itself is the requestId tombstone. A later spawn checks it.
      return;
    }
    if (!link || parent?.deviceId !== record.peerDeviceId || !new RemoteJobPrincipal(link.peerDeviceId).authorizes(link, record.peerDeviceId)) {
      console.warn('[RemoteJobStopHandler] dropped stop for a job without a matching remote parent.');
      return;
    }
    if (body.mode === 'wrap_up') {
      const stopPrincipal = new RemoteJobPrincipal(record.peerDeviceId).stop(body.stopId, true);
      const taskIndex = body.taskIndex ?? link.localTaskIndex;
      const receipts = await this.wrapUp.request(link.localJobId, [taskIndex], stopPrincipal, body.reason,
        (body.graceMs ?? 120_000) / 1_000, `Please wrap up this task soon. Stop reason: ${ body.reason }`);
      if (receipts.some(receipt => receipt.delivery === 'not-queued')) {
        await this.stopNow(record.peerDeviceId, link, { ...body, mode: 'now', taskIndex });
      }
      return;
    }
    await this.stopNow(record.peerDeviceId, link, body);
  }

  async stopUnlaunched(peerDeviceId: string, requestId: string, link: AgentJobRemoteLink, job: AgentJob): Promise<void> {
    const principal = new RemoteJobPrincipal(peerDeviceId).stop(`tombstone:${ requestId }`);
    await this.jobs.stopJobTask(job.jobId, link.localTaskIndex, principal, 'Stopped before remote launch.');
  }

  async peerRevoked(peerDeviceId: string): Promise<void> {
    const links = (await this.links.listForPeer(peerDeviceId)).filter(link => link.role === 'executor');
    for (const link of links) {
      const principal = { kind: 'system', component: 'peer-revoked' } as const;
      await this.jobs.stopJobTask(link.localJobId, link.localTaskIndex, principal, 'Parent device was revoked.').catch(error => {
        console.warn(`[RemoteJobStopHandler] revoke stop failed for ${ link.localJobId }#${ link.localTaskIndex }:`, error);
      });
    }
  }

  private async resolveLink(peerDeviceId: string, body: RemoteJobStopBody): Promise<AgentJobRemoteLink | undefined> {
    const links = await this.links.listForPeer(peerDeviceId);
    if (body.remoteJobId) {
      return links.find(link => link.role === 'executor' && link.localJobId === body.remoteJobId &&
        (body.taskIndex === undefined || link.localTaskIndex === body.taskIndex));
    }
    if (!body.requestId) return undefined;
    const accepted = await this.links.findByRequest(peerDeviceId, body.requestId);
    if (accepted) return accepted.role === 'executor' ? accepted : undefined;
    const existing = await this.repository.findJobForRequestFromPeer(peerDeviceId, body.requestId);
    if (!existing) return undefined;
    const parent = this.parents.parse(existing.parentThreadId);
    const job = await this.jobs.getJob(existing.jobId);
    if (!parent || parent.deviceId !== peerDeviceId || !job) return undefined;
    return this.links.create({
      localJobId: job.jobId,
      localTaskIndex: 0,
      role: 'executor',
      peerDeviceId,
      peerDeviceName: this.peerName(peerDeviceId),
      remoteJobId: parent.jobId,
      remoteTaskIndex: parent.taskIndex,
      requestId: body.requestId,
      parentThreadId: existing.parentThreadId,
      linkState: 'down',
    });
  }

  private async stopNow(peerDeviceId: string, link: AgentJobRemoteLink, body: RemoteJobStopBody): Promise<void> {
    const receivedAt = this.now();
    const principal = new RemoteJobPrincipal(peerDeviceId).stop(body.stopId);
    const taskIndex = body.taskIndex;
    if (taskIndex === undefined) await this.jobs.stopJobCascade(link.localJobId, principal, body.reason);
    else await this.jobs.stopJobTask(link.localJobId, taskIndex, principal, body.reason);
    const job = await this.jobs.getJob(link.localJobId);
    if (!job) return;
    const stoppedAt = this.stoppedAt(job, taskIndex);
    const stopped: RemoteJobStoppedBody = {
      v: 1,
      stopId: body.stopId,
      remoteJobId: job.jobId,
      ...(taskIndex !== undefined ? { taskIndex } : {}),
      receivedAt: new Date(receivedAt).toISOString(),
      stoppedAt: new Date(stoppedAt).toISOString(),
      partial: this.hasPartialResult(job, taskIndex),
    };
    await this.sender.send(peerDeviceId, 'job.stopped', stopped, {
      id: this.ids.create(`${ peerDeviceId }:${ body.stopId }:stopped:${ taskIndex ?? 'job' }`),
      urgent: true,
    });
  }

  private stoppedAt(job: AgentJob, taskIndex?: number): number {
    const tasks = taskIndex === undefined ? job.tasks : [job.tasks[taskIndex]].filter(Boolean);
    return Math.max(...tasks.map(task => task.finishedAt ?? 0)) || this.now();
  }

  private hasPartialResult(job: AgentJob, taskIndex?: number): boolean {
    const tasks = taskIndex === undefined ? job.tasks : [job.tasks[taskIndex]].filter(Boolean);
    return tasks.some(task => task.returnedAt !== undefined || task.result !== undefined || Boolean(task.completion));
  }
}
