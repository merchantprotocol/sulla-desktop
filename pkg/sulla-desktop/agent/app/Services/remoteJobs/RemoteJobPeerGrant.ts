// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LinkPeer, MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkPort } from './MacLinkPort';

/** Reads the receiving Mac's explicit, per-peer permission for remote job control. */
export class RemoteJobPeerGrant {
  constructor(private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkPort.instance()) {}

  allowsJobs(deviceId: string): boolean {
    const peer = this.link().peer(deviceId);
    return (peer as (LinkPeer & { grants?: { useThisMac?: unknown } }) | undefined)?.grants?.useThisMac === true;
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
