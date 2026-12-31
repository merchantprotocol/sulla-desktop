// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobRemoteLink, AgentJobRemoteLinkRepository } from '../../Repositories/AgentJobRemoteLinkRepository';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import type { AgentJobService } from '../AgentJobService';
import type { JobWrapUpService } from '../JobWrapUpService';
import type { RemoteJobInboxRecord } from '../../Repositories/RemoteJobInboxRepository';
import type { RemoteJobRejectedBody, RemoteJobStopBody, RemoteJobStoppedBody } from './RemoteJobProtocol';
import { RemoteJobProtocol } from './RemoteJobProtocol';
import type { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import { RemoteJobPrincipal } from './RemoteJobPrincipal';
import { RemoteParentThreadId } from './RemoteParentThreadId';
import type { RemoteJobPeerBinding } from './RemoteJobPeerAuthorization';
import { RemoteJobPeerGrant } from './RemoteJobPeerGrant';

type RemoteStopJobStore = Pick<AgentJobService, 'getJob' | 'stopJobTask' | 'stopJobCascade'>;
type RemoteStopLinkStore = Pick<AgentJobRemoteLinkRepository, 'findByRequest' | 'listForPeer'>;
type RemoteStopCascadeStore = { cascadeJobs(jobId: string): Promise<AgentJob[]> };

/** Authorizes executor stops at the parent-device link before invoking the existing local stop/wrap-up services. */
export class RemoteJobStopHandler {
  static readonly GRANT_WITHDRAWN_REASON = 'The executor device withdrew its grant allowing this device to use it.';
  private readonly ids = new RemoteJobEnvelopeId();
  private readonly parents = new RemoteParentThreadId();

  constructor(
    private readonly jobs: RemoteStopJobStore,
    private readonly links: RemoteStopLinkStore,
    private readonly wrapUp: Pick<JobWrapUpService, 'request'>,
    private readonly sender: RemoteJobEnvelopeSender,
    private readonly now: () => number = Date.now,
    private readonly isPairBindingCurrent: (binding: RemoteJobPeerBinding) => boolean = () => false,
    private readonly cascades?: RemoteStopCascadeStore,
    private readonly peerGrant: Pick<RemoteJobPeerGrant, 'allowsJobs'> = new RemoteJobPeerGrant(),
    private readonly peerName: (deviceId: string) => string = deviceId => deviceId,
  ) {}

  async handle(record: RemoteJobInboxRecord): Promise<void> {
    if (!this.isPairBindingCurrent(record)) return;
    if (!this.peerGrant.allowsJobs(record.peerDeviceId)) {
      await this.rejectNotGranted(record);
      return;
    }
    if (!RemoteJobProtocol.validate(record.type, record.body)) return;
    const body = record.body as RemoteJobStopBody;
    if (body.parentDeviceId !== record.peerDeviceId) {
      console.warn('[RemoteJobStopHandler] dropped stop whose parent device did not match its authenticated sender.');
      return;
    }
    const link = await this.resolveLink(record.peerDeviceId, body);
    const parent = this.parents.parse(link?.parentThreadId);
    if (!link && body.requestId) {
      // The durable inbox row itself is the requestId tombstone. A later spawn checks it.
      return;
    }
    if (!link || !this.isAuthorized(record) || !this.isPairBindingCurrent(link) || link.peerEpoch !== record.peerEpoch ||
      link.peerKeyFingerprint !== record.peerKeyFingerprint || link.peerPairedAt !== record.peerPairedAt ||
      parent?.deviceId !== record.peerDeviceId || !new RemoteJobPrincipal(link.peerDeviceId).authorizes(link, record.peerDeviceId)) {
      console.warn('[RemoteJobStopHandler] dropped stop for a job without a matching remote parent.');
      return;
    }
    if (body.mode === 'wrap_up') {
      const stopPrincipal = new RemoteJobPrincipal(record.peerDeviceId).stop(body.stopId, true);
      const taskIndex = body.taskIndex ?? link.localTaskIndex;
      const receipts = await this.wrapUp.request(link.localJobId, [taskIndex], stopPrincipal, body.reason,
        (body.graceMs ?? 120_000) / 1_000, `Please wrap up this task soon. Stop reason: ${ body.reason }`);
      if (receipts.some(receipt => receipt.delivery === 'not-queued')) {
        await this.stopNow(record.peerDeviceId, link, { ...body, mode: 'now' });
      } else {
        this.scheduleDescendantCascade(link.localJobId, record.peerDeviceId, body.stopId, body.reason, body.graceMs ?? 120_000);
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
    await this.stopPeerJobs(peerDeviceId, 'Parent device was revoked.', 'peer-revoked');
  }

  async peerGrantRevoked(peerDeviceId: string): Promise<void> {
    await this.stopPeerJobs(peerDeviceId, RemoteJobStopHandler.GRANT_WITHDRAWN_REASON, 'peer-grant-revoked');
  }

  async revokeStaleBindings(peerDeviceId: string): Promise<void> {
    const links = (await this.links.listForPeer(peerDeviceId)).filter(link => link.role === 'executor' && !this.isPairBindingCurrent(link));
    for (const link of links) await this.stopRevokedLink(link, 'Parent device was revoked.', 'peer-revoked');
  }

  private async stopPeerJobs(peerDeviceId: string, reason: string, component: string): Promise<void> {
    const links = (await this.links.listForPeer(peerDeviceId)).filter(link => link.role === 'executor');
    for (const link of links) await this.stopRevokedLink(link, reason, component);
  }

  private async stopRevokedLink(link: AgentJobRemoteLink, reason: string, component: string): Promise<void> {
    const principal = { kind: 'system', component } as const;
    await this.jobs.stopJobCascade(link.localJobId, principal, reason).catch(error => {
      console.warn(`[RemoteJobStopHandler] revoke stop failed for ${ link.localJobId }#${ link.localTaskIndex }:`, error);
    });
  }

  private isAuthorized(record: RemoteJobInboxRecord): boolean {
    return this.isPairBindingCurrent(record) && this.peerGrant.allowsJobs(record.peerDeviceId);
  }

  private async rejectNotGranted(record: RemoteJobInboxRecord): Promise<void> {
    const parsed = RemoteJobProtocol.parse(record.type, record.body);
    if (!parsed || !('requestId' in parsed)) return;
    const name = this.peerName(record.peerDeviceId).trim() || record.peerDeviceId;
    const body: RemoteJobRejectedBody = {
      v: 1,
      requestId: parsed.requestId,
      code: 'not_granted',
      message: `This device hasn't allowed ${ name } to use it. Allow it in Settings on this device.`,
    };
    await this.sender.sendTerminalNotice(record.peerDeviceId, 'job.rejected', body, {
      id: this.ids.create(`${ record.peerDeviceId }:${ body.requestId }:rejected:not_granted`),
    });
  }

  private async resolveLink(peerDeviceId: string, body: RemoteJobStopBody): Promise<AgentJobRemoteLink | undefined> {
    const link = await this.links.findByRequest(peerDeviceId, body.requestId);
    if (!link || link.role !== 'executor') return undefined;
    if ((body.remoteJobId !== undefined && body.remoteJobId !== link.localJobId) ||
      (body.taskIndex !== undefined && body.taskIndex !== link.localTaskIndex)) return undefined;
    return link;
  }

  private async stopNow(peerDeviceId: string, link: AgentJobRemoteLink, body: RemoteJobStopBody): Promise<void> {
    const receivedAt = this.now();
    const principal = new RemoteJobPrincipal(peerDeviceId).stop(body.stopId);
    // An executor job is always a one-task job. A remote stop is a job stop,
    // even when the wire receipt includes that task's index; descendants must
    // not outlive their remotely-owned parent.
    await this.jobs.stopJobCascade(link.localJobId, principal, body.reason);
    const job = await this.jobs.getJob(link.localJobId);
    if (!job) return;
    const taskIndex = link.localTaskIndex;
    const stoppedAt = this.stoppedAt(job, taskIndex);
    const stopped: RemoteJobStoppedBody = {
      v: 1,
      stopId: body.stopId,
      requestId: body.requestId,
      remoteJobId: job.jobId,
      taskIndex,
      receivedAt: new Date(receivedAt).toISOString(),
      stoppedAt: new Date(stoppedAt).toISOString(),
      partial: this.hasPartialResult(job, taskIndex),
    };
    await this.sender.sendTerminalNotice(peerDeviceId, 'job.stopped', stopped, {
      id: this.ids.create(`${ peerDeviceId }:${ body.stopId }:stopped:${ taskIndex ?? 'job' }`),
      urgent: true,
    });
  }

  private scheduleDescendantCascade(jobId: string, peerDeviceId: string, stopId: string, reason: string, graceMs: number): void {
    if (!this.cascades) return;
    const timer = setTimeout(() => {
      void this.stopDescendants(jobId, peerDeviceId, stopId, reason).catch(error => {
        console.warn(`[RemoteJobStopHandler] wrap-up descendant stop failed for ${ jobId }:`, (error as Error).message);
      });
    }, Math.max(0, graceMs));
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }

  private async stopDescendants(jobId: string, peerDeviceId: string, stopId: string, reason: string): Promise<void> {
    const descendants = await this.cascades?.cascadeJobs(jobId) ?? [];
    const principal = new RemoteJobPrincipal(peerDeviceId).stop(stopId, true);
    // A descendant can have already settled while one of its own children is
    // still live, so visit every discovered job instead of relying on the
    // root's status to keep the entire tree eligible for a cascade.
    for (const descendant of descendants) {
      if (descendant.jobId === jobId) continue;
      await this.jobs.stopJobCascade(descendant.jobId, principal, reason).catch(error => {
        console.warn(`[RemoteJobStopHandler] wrap-up descendant stop failed for ${ descendant.jobId }:`, (error as Error).message);
      });
    }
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
