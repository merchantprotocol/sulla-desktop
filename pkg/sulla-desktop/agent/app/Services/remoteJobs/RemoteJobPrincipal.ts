// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { StopPrincipal, type StopPrincipalValue } from '../../ValueObjects/StopPrincipal';
import type { AgentJobRemoteLink } from '../../Repositories/AgentJobRemoteLinkRepository';

/** Authenticated peer identity used only after matching an executor link to the envelope sender. */
export class RemoteJobPrincipal {
  constructor(readonly deviceId: string) {}

  authorizes(link: AgentJobRemoteLink | undefined, senderDeviceId: string): boolean {
    return Boolean(link && link.role === 'executor' && link.peerDeviceId === this.deviceId && this.deviceId === senderDeviceId);
  }

  stop(stopId: string, wrapUp = false): StopPrincipalValue {
    return StopPrincipal.system(`${ wrapUp ? 'remote-wrap-up' : 'remote-job-stop' }:${ this.deviceId }:${ stopId }`);
  }
}
