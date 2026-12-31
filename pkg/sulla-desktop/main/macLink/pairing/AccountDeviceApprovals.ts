// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface AccountApprovedPeer {
  deviceId: string;
  deviceName: string;
  devicePublicKey: string;
  nodeIp4?: string;
}

/** Epic E injection seam; approval state is provided by the owning account layer. */
export interface IAccountDeviceApprovals {
  approvedPeers(): Promise<Array<AccountApprovedPeer>>;
  on(event: 'changed', callback: () => void): () => void;
}

/** Safe default until the Epic E provider is installed. */
export class NullAccountDeviceApprovals implements IAccountDeviceApprovals {
  approvedPeers(): Promise<Array<AccountApprovedPeer>> { return Promise.resolve([]) }
  on(_event: 'changed', _callback: () => void): () => void { return () => undefined }
}
