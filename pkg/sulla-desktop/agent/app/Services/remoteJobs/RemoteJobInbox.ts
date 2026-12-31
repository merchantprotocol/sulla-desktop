// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkEnvelope, MacLink } from '../../../../main/macLink/MacLinkContract';
import { MAC_LINK_JOBS_REPLY_CHANNEL } from '../../../../main/macLink/MacLinkChannelNames';
import { MacLinkPort } from './MacLinkPort';
import { RemoteJobInboxRepository } from '../../Repositories/RemoteJobInboxRepository';
import { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import { RemoteJobPeerAuthorization } from './RemoteJobPeerAuthorization';
import { RemoteJobChannelPolicy } from './RemoteJobChannelPolicy';

/** Persists durable jobs and jobs.reply envelopes before acknowledging the link. */
export class RemoteJobInbox {
  private static readonly ACK_BUDGET_MS = 180;
  private readonly unsubscribes: Array<() => void> = [];
  private activeLink?: MacLink;

  constructor(
    private readonly repository: Pick<RemoteJobInboxRepository, 'insert'> = new RemoteJobInboxRepository(),
    private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkPort.instance(),
    private readonly now: () => number = Date.now,
    private readonly authorization = new RemoteJobPeerAuthorization(linkSource),
    private readonly channelPolicy: RemoteJobChannelPolicy = new RemoteJobChannelPolicy(),
  ) {}

  start(processor: RemoteJobInboxProcessor): void {
    const link = this.link();
    if (this.activeLink !== link) {
      for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
      this.activeLink = link;
      const persist = async(envelope: LinkEnvelope): Promise<void> => {
        if (!this.channelPolicy.allows(envelope)) {
          // Acknowledge and drop: retrying a type on the wrong channel can never become valid.
          console.warn(`[RemoteJobInbox] dropped ${ envelope.type } that arrived on ${ envelope.channel }; that type is not allowed on this channel.`);
          return;
        }
        const binding = this.authorization.capture(envelope);
        if (!binding) throw new Error('Jobs-channel envelope no longer belongs to a currently paired device.');
        await this.persistBeforeAck(envelope, binding);
        processor.wake();
      };
      this.unsubscribes.push(link.handle('jobs', persist));
      this.unsubscribes.push(link.handle(MAC_LINK_JOBS_REPLY_CHANNEL, persist));
    }
    processor.start();
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    this.activeLink = undefined;
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }

  private async persistBeforeAck(envelope: LinkEnvelope, binding: NonNullable<ReturnType<RemoteJobPeerAuthorization['capture']>>): Promise<void> {
    const startedAt = this.now();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const persisted = this.repository.insert({
      envelopeId: envelope.id,
      peerDeviceId: envelope.from,
      peerEpoch: binding.peerEpoch!,
      peerKeyFingerprint: binding.peerKeyFingerprint!,
      peerPairedAt: binding.peerPairedAt!,
      sequence: envelope.seq,
      type: envelope.type,
      body: envelope.body,
      receivedAt: startedAt,
    });
    try {
      await Promise.race([
        persisted,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Remote-job inbox persistence exceeded the 180 ms acknowledgement budget; the envelope was not acknowledged.')),
            RemoteJobInbox.ACK_BUDGET_MS);
        }),
      ]);
      const elapsedMs = this.now() - startedAt;
      if (elapsedMs >= 150) console.warn(`[RemoteJobInbox] durable persist-and-ack took ${ elapsedMs } ms (budget ${ RemoteJobInbox.ACK_BUDGET_MS } ms).`);
    } catch (error) {
      const elapsedMs = this.now() - startedAt;
      if (elapsedMs >= RemoteJobInbox.ACK_BUDGET_MS) {
        console.warn(`[RemoteJobInbox] persist-and-ack exceeded ${ RemoteJobInbox.ACK_BUDGET_MS } ms; the link will retry the unacknowledged envelope.`);
      }
      throw error;
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }
}
