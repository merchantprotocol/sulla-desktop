// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { hostname } from 'node:os';
import type { LinkPeer, MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkPort } from './MacLinkPort';

export interface RemoteDeviceSummary {
  deviceId: string; name: string; self: boolean; online: boolean; route: 'direct' | 'cloud' | 'offline';
  lastSeenAt: number; allowsYouToRun?: 'unknown'; rttMs?: number;
}
export type RemoteDeviceResolution = { ok: true; device: RemoteDeviceSummary } | { ok: false; error: string };
export type MacLinkSource = MacLink | (() => MacLink);

/** Resolves only the local Mac or currently paired peers exposed by MacLink. */
export class RemoteDeviceDirectory {
  constructor(private readonly linkSource: MacLinkSource = () => MacLinkPort.instance(), private readonly selfName: () => string = () => hostname().split('.')[0] || 'This device') {}

  list(): RemoteDeviceSummary[] {
    const link = this.link();
    const localId = link.localDeviceId();
    return [
      { deviceId: localId, name: this.selfName(), self: true, online: true, route: 'direct', lastSeenAt: Date.now() },
      ...link.peers().map(peer => this.toSummary(peer)),
    ];
  }

  resolve(target: string): RemoteDeviceResolution {
    const normalized = target.trim().toLocaleLowerCase();
    if (!normalized) return { ok: false, error: 'targetDevice must be a paired device id or exact name.' };
    const self = this.list()[0];
    if (normalized === self.deviceId.toLocaleLowerCase() || normalized === self.name.toLocaleLowerCase()) return { ok: true, device: self };
    const matches = this.link().peers().filter(peer => peer.deviceId.toLocaleLowerCase() === normalized || peer.name.trim().toLocaleLowerCase() === normalized);
    if (!matches.length) return { ok: false, error: `Unknown or revoked device "${ target }". Use agents/list_paired_devices to see paired devices.` };
    if (matches.length > 1) return { ok: false, error: `Device name "${ target }" is ambiguous. Use its exact deviceId from agents/list_paired_devices.` };
    return { ok: true, device: this.toSummary(matches[0]) };
  }

  private toSummary(peer: LinkPeer): RemoteDeviceSummary {
    return { deviceId: peer.deviceId, name: peer.name, self: false, online: peer.online, route: peer.route, lastSeenAt: peer.lastSeenAt,
      allowsYouToRun: 'unknown',
      ...(peer.rttMs !== undefined ? { rttMs: peer.rttMs } : {}) };
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
