// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RemoteLinkSendOptions, RemoteMacLink, RemoteMacLinkSource } from './RemoteMacLink';
import { RemoteJobPayloadCodec } from './RemoteJobPayloadCodec';
import { RemoteJobEnvelopeId } from './RemoteJobEnvelopeId';
import type { RemoteJobMessageType } from './RemoteJobProtocol';

export interface RemoteJobSendOptions {
  id: string;
  urgent?: boolean;
}

/** Encodes every egress through the protocol allowlist and persists every part before returning. */
export class RemoteJobEnvelopeSender {
  constructor(
    private readonly linkSource?: RemoteMacLinkSource,
    private readonly codec: RemoteJobPayloadCodec = new RemoteJobPayloadCodec(),
    private readonly ids: RemoteJobEnvelopeId = new RemoteJobEnvelopeId(),
  ) {}

  async send(peerDeviceId: string, type: RemoteJobMessageType, body: unknown, options: RemoteJobSendOptions): Promise<boolean> {
    const encoded = this.codec.encode(type, body);
    for (const item of encoded) {
      const part = item.body && 'part' in item.body ? item.body.part : undefined;
      const id = item.id ?? (part && part.count > 1 ? this.ids.create(`${ options.id }:part:${ part.index }`) : options.id);
      const sendOptions: RemoteLinkSendOptions = { id, ...(options.urgent ? { urgent: true } : {}) };
      const receipt = await this.link().send(peerDeviceId, 'jobs', item.type, item.body, sendOptions);
      if (!receipt.persisted) return false;
    }
    return true;
  }

  private link(): RemoteMacLink {
    if (!this.linkSource) throw new Error('Mac Link is unavailable in this process; inject it from the desktop main process.');
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
