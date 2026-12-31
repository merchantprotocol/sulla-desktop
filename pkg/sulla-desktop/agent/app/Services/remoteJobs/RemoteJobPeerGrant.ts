// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MacLink } from '../../../../main/macLink/MacLinkContract';
import { MacLinkPort } from './MacLinkPort';

/** Checks explicit per-peer grants for inbound jobs and outbound job requests. */
export class RemoteJobPeerGrant {
  constructor(private readonly linkSource: MacLink | (() => MacLink) = () => MacLinkPort.instance()) {}

  allowsJobs(deviceId: string): boolean {
    return this.link().peer(deviceId)?.grants.useThisMac === true;
  }

  /** Requires this Mac's explicit grant to initiate jobs on the paired peer. */
  allowsOutboundJobs(deviceId: string): boolean {
    return this.link().peer(deviceId)?.grants.thisMacCanUse === true;
  }

  private link(): MacLink {
    return typeof this.linkSource === 'function' ? this.linkSource() : this.linkSource;
  }
}
