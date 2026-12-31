// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentJobRemoteLinkRepository } from './AgentJobRemoteLinkRepository';
import type { AgentJobCheckinReceipt } from '../../../database/models/AgentJobMessagingModel';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import { RemoteJobEnvelopeSender } from './RemoteJobEnvelopeSender';
import { RemoteParentThreadId } from './RemoteParentThreadId';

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
}
