// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import type { AgentJobCheckinReceipt } from '../../../database/models/AgentJobMessagingModel';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteParentThreadId } from './RemoteParentThreadId';
import { MacLinkError } from '../../../../main/macLink/MacLinkContract';

/** Forwards durable E-side check-ins instead of trying to address a fake local parent thread. */
export class RemoteCheckinForwarder {
  private readonly parents = new RemoteParentThreadId();

  constructor(
    private readonly links: Pick<AgentJobRemoteLinkRepository, 'findByLocalTask' | 'recordCheckin'> = new AgentJobRemoteLinkRepository(),
    private readonly sender: RemoteJobEnvelopeSender = new RemoteJobEnvelopeSender(),
    private readonly ids: RemoteJobEnvelopeId = new RemoteJobEnvelopeId(),
  ) {}

  async forward(receipt: AgentJobCheckinReceipt): Promise<boolean> {
    const { target, checkin } = receipt;
    const parent = this.parents.parse(target.parentThreadId);
    if (!parent) return false;
    const link = await this.links.findByLocalTask(target.jobId, target.taskIndex);
    if (!link || link.role !== 'executor' || link.peerDeviceId !== parent.deviceId) return false;
    const checkinId = this.ids.create(`${ target.jobId }:${ target.taskIndex }:${ checkin.createdAt }:${ checkin.step }:${ checkin.summary }:${ JSON.stringify(checkin.blockers) }:${ JSON.stringify(checkin.filesTouched) }`);
    const persisted = await this.sender.send(link.peerDeviceId, 'job.checkin', {
      v: 1,
      remoteJobId: target.jobId,
      taskIndex: target.taskIndex,
      checkinId,
      summary: checkin.summary,
      ...(checkin.blockers.length ? { blockers: checkin.blockers } : {}),
      ...(checkin.filesTouched.length ? { filesTouched: checkin.filesTouched } : {}),
      at: new Date(checkin.createdAt).toISOString(),
    }, { id: this.ids.checkin(target.jobId, target.taskIndex, checkinId) });
    if (persisted) await this.links.recordCheckin(link.localJobId, link.localTaskIndex, new Date(checkin.createdAt).toISOString());
    return persisted;
  }

  /** Secret-guard failures retry only a fixed redacted summary; other failures remain retryable by the startup sweep. */
  async forwardSafely(receipt: AgentJobCheckinReceipt): Promise<boolean> {
    try { return await this.forward(receipt) }
    catch (error) {
      if (!(error instanceof MacLinkError) || error.code !== 'secret_detected') throw error;
      return this.forward({
        ...receipt,
        checkin: {
          ...receipt.checkin,
          step: 'remote progress',
          summary: 'A progress update was withheld by the credential safety guard.',
          filesTouched: [],
          blockers: [],
        },
      });
    }
  }
}
