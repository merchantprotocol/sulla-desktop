// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ApprovedClients } from '../../cloud/approvedClients';
import { clientIdFromPublicKey, isRawEd25519Key } from '../../cloud/secureChannelProtocol';
import type { ApprovedClient } from '../../cloud/secureChannelProtocol';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';

/** Keeps paired Mac public keys in the inbound DesktopChannel trust store with MacLink-only rights. */
export class ApprovedClientsPeerDirectoryAdapter {
  private readonly unsubscribe: () => void;

  constructor(private readonly peers: PeerDirectory) {
    this.unsubscribe = peers.onChange(records => this.synchronize(records));
    this.synchronize(peers.list());
  }

  close(): void { this.unsubscribe() }

  private synchronize(records: PairedPeerRecord[]): void {
    const next = new Map<string, ApprovedClient>();
    for (const peer of records) {
      if (peer.revokedAt || !isRawEd25519Key(peer.publicKey)) continue;
      const clientId = clientIdFromPublicKey(peer.publicKey);
      next.set(clientId, {
        clientId,
        publicKey: peer.publicKey,
        label: peer.name,
        surface: 'mac-link',
        approvedAt: new Date(peer.pairedAt).toISOString(),
      });
    }

    const nextIds = new Set(next.keys());
    // Reconcile the durable store rather than only this instance's additions:
    // after a restart, revoked peers are absent from `records` but their old
    // approvals may still be persisted. `desktop` is the legacy MacLink label.
    for (const client of ApprovedClients.list()) {
      if ((client.surface === 'mac-link' || client.surface === 'desktop') && !nextIds.has(client.clientId)) {
        ApprovedClients.remove(client.clientId);
      }
    }
    for (const [clientId, client] of next) {
      const existing = ApprovedClients.get(clientId);
      if (!existing || existing.publicKey !== client.publicKey || existing.label !== client.label
          || existing.surface !== client.surface || existing.approvedAt !== client.approvedAt) {
        ApprovedClients.add(client);
      }
    }
  }
}
