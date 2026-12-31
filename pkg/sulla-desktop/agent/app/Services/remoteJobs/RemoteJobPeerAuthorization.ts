// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RemoteLinkEnvelope, RemoteMacLink, RemoteMacLinkSource } from './RemoteMacLink';

/** Pair generation proof captured only after the authenticated link accepted an envelope. */
export interface RemoteJobPeerBinding {
  peerDeviceId: string;
  peerEpoch: string | null;
  peerKeyFingerprint: string | null;
  peerPairedAt: number | null;
}

/** Revalidates durable jobs-channel work against the peer currently pinned by MacLink. */
export class RemoteJobPeerAuthorization {
  constructor(private readonly linkSource?: RemoteMacLinkSource) {}

  capture(envelope: RemoteLinkEnvelope): RemoteJobPeerBinding | undefined {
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

  private link(): RemoteMacLink {
    if (!this.linkSource) throw new Error('Mac Link is unavailable in this process; inject it from the desktop main process.');
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
