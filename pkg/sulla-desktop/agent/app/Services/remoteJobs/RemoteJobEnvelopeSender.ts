// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LinkChannel, LinkSendOptions, MacLink } from '../../../../main/macLink/MacLinkContract';
import { MAC_LINK_JOBS_REPLY_CHANNEL } from '../../../../main/macLink/MacLinkChannelNames';
import { MacLinkPort } from './MacLinkPort';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import { RemoteJobPeerGrant } from './RemoteJobPeerGrant';
import type { RemoteJobMessageType } from './RemoteJobProtocol';

export interface RemoteJobSendOptions {
  id: string;
  urgent?: boolean;
}

/** Encodes every egress through the protocol allowlist and persists every part before returning. */
export class RemoteJobEnvelopeSender {
  constructor(
    private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkPort.instance(),
    private readonly codec: RemoteJobPayloadCodec = new RemoteJobPayloadCodec(),
    private readonly ids: RemoteJobEnvelopeId = new RemoteJobEnvelopeId(),
    private readonly peerGrant: Pick<RemoteJobPeerGrant, 'allowsJobs' | 'allowsOutboundJobs'> = new RemoteJobPeerGrant(linkSource),
  ) {}

  async send(peerDeviceId: string, type: RemoteJobMessageType, body: unknown, options: RemoteJobSendOptions): Promise<boolean> {
    return this.sendOnChannel(peerDeviceId, 'jobs', type, body, options);
  }

  async sendReply(peerDeviceId: string, type: RemoteJobMessageType, body: unknown, options: RemoteJobSendOptions): Promise<boolean> {
    return this.sendOnChannel(peerDeviceId, MAC_LINK_JOBS_REPLY_CHANNEL, type, body, options);
  }

  async sendTerminalNotice(
    peerDeviceId: string,
    type: 'job.rejected' | 'job.stopped',
    body: unknown,
    options: RemoteJobSendOptions,
  ): Promise<boolean> {
    if (type !== 'job.rejected' && type !== 'job.stopped') {
      throw new TypeError(`Remote job message ${ type } is not a terminal notice`);
    }
    return this.sendOnChannel(peerDeviceId, MAC_LINK_JOBS_REPLY_CHANNEL, type, body, options, true);
  }

  private async sendOnChannel(
    peerDeviceId: string,
    channel: LinkChannel,
    type: RemoteJobMessageType,
    body: unknown,
    options: RemoteJobSendOptions,
    terminalNotice = false,
  ): Promise<boolean> {
    if (!terminalNotice) {
      const allowed = channel === MAC_LINK_JOBS_REPLY_CHANNEL
        ? this.peerGrant.allowsJobs(peerDeviceId)
        : this.peerGrant.allowsOutboundJobs(peerDeviceId);
      if (!allowed) throw new Error(`Remote jobs are not granted in this direction for paired device ${ peerDeviceId }.`);
    }
    const encoded = this.codec.encode(type, body);
    for (const item of encoded) {
      const part = item.body && 'part' in item.body ? item.body.part : undefined;
      const id = item.id ?? (part && part.count > 1 ? this.ids.create(`${ options.id }:part:${ part.index }`) : options.id);
      const sendOptions: LinkSendOptions = {
        id,
        ...(options.urgent ? { urgent: true } : {}),
        ...(terminalNotice ? { notice: 'terminal' } : {}),
      };
      const receipt = await this.link().send(peerDeviceId, channel, item.type, item.body, sendOptions);
      if (!receipt.persisted) return false;
    }
    return true;
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
