// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkEnvelope, MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkRegistry } from '../../../../main/macLink/MacLinkRegistry';
import { RemoteJobInboxRepository } from './RemoteJobInboxRepository';
import { RemoteJobInboxProcessor } from './RemoteJobInboxProcessor';

/** Fast durable jobs-channel adapter: persist idempotently, schedule work, then ack the link. */
export class RemoteJobInbox {
  private unsubscribe?: () => void;

  constructor(
    private readonly repository: Pick<RemoteJobInboxRepository, 'insert'> = new RemoteJobInboxRepository(),
    private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkRegistry.instance(),
    private readonly now: () => number = Date.now,
  ) {}

  start(processor: RemoteJobInboxProcessor): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.link().handle('jobs', async(envelope: LinkEnvelope) => {
      await this.repository.insert({
        envelopeId: envelope.id,
        peerDeviceId: envelope.from,
        sequence: envelope.seq,
        type: envelope.type,
        body: envelope.body,
        receivedAt: this.now(),
      });
      processor.wake();
    });
    processor.start();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
