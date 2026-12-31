// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RemoteLinkEnvelope, RemoteMacLink, RemoteMacLinkSource } from './RemoteMacLink';
import { RemoteJobInboxRepository } from './RemoteJobInboxRepository';
import { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';
import { RemoteJobPeerAuthorization } from './RemoteJobPeerAuthorization';

/** Fast durable jobs-channel adapter: persist idempotently, schedule work, then ack the link. */
export class RemoteJobInbox {
  private static readonly ACK_BUDGET_MS = 180;
  private unsubscribe?: () => void;
  private activeLink?: RemoteMacLink;

  constructor(
    private readonly repository: Pick<RemoteJobInboxRepository, 'insert'> = new RemoteJobInboxRepository(),
    private readonly linkSource?: RemoteMacLinkSource,
    private readonly now: () => number = Date.now,
    private readonly authorization = new RemoteJobPeerAuthorization(linkSource),
  ) {}

  start(processor: RemoteJobInboxProcessor): void {
    const link = this.link();
    if (this.activeLink !== link) {
      this.unsubscribe?.();
      this.activeLink = link;
      this.unsubscribe = link.handle('jobs', async(envelope: RemoteLinkEnvelope) => {
        const binding = this.authorization.capture(envelope);
        if (!binding) throw new Error('Jobs-channel envelope no longer belongs to a currently paired Mac.');
        await this.persistBeforeAck(envelope, binding);
        processor.wake();
      });
    }
    processor.start();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.activeLink = undefined;
  }

  private link(): RemoteMacLink {
    if (!this.linkSource) throw new Error('Mac Link is unavailable in this process; inject it from the desktop main process.');
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }

  private async persistBeforeAck(envelope: RemoteLinkEnvelope, binding: NonNullable<ReturnType<RemoteJobPeerAuthorization['capture']>>): Promise<void> {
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
