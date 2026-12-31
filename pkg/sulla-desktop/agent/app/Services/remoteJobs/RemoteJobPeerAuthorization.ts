// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkEnvelope, MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkRegistry } from '../../../../main/macLink/MacLinkRegistry';

/** Pair generation proof captured only after the authenticated link accepted an envelope. */
export interface RemoteJobPeerBinding {
  peerDeviceId: string;
  peerEpoch: string | null;
  peerKeyFingerprint: string | null;
  peerPairedAt: number | null;
}

/** Revalidates durable jobs-channel work against the peer currently pinned by MacLink. */
export class RemoteJobPeerAuthorization {
  constructor(private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkRegistry.instance()) {}

  capture(envelope: LinkEnvelope): RemoteJobPeerBinding | undefined {
    const peer = this.link().peer(envelope.from);
    if (!peer || !envelope.epoch.trim() || !peer.keyFingerprint.trim() || !Number.isFinite(peer.pairedAt)) return undefined;
    return {
      peerDeviceId: envelope.from,
      peerEpoch: envelope.epoch,
      peerKeyFingerprint: peer.keyFingerprint,
      peerPairedAt: peer.pairedAt,
    };
  }

  isCurrent(binding: RemoteJobPeerBinding): boolean {
    if (!binding.peerEpoch?.trim() || !binding.peerKeyFingerprint?.trim() || !Number.isFinite(binding.peerPairedAt)) return false;
    const peer = this.link().peer(binding.peerDeviceId);
    return Boolean(peer && peer.keyFingerprint === binding.peerKeyFingerprint && peer.pairedAt === binding.peerPairedAt);
  }

  matches(binding: RemoteJobPeerBinding, peerEpoch: string | null): boolean {
    return this.isCurrent(binding) && binding.peerEpoch === peerEpoch;
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
