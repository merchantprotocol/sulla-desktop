// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DeferredStallInput } from '../app/Services/DeferredStallInput';
import { pendingSteers } from '../utils/steerChannel';

/**
 * Answers "is there still input a parked runner has not read?" for one live
 * delegated state. Every wake producer injects its input as a steer that
 * stays steerPending until a provider call reads it, so a wake latched while
 * the runner was mid-turn is honoured only while such input remains. Once the
 * turn read it, the latch is stale and must not start an empty wake turn
 * (which would count toward the empty-wake bound).
 */
export class DelegatedPendingInputProbe {
  constructor(private readonly state: { messages: any[] }) {}

  hasUnreadInput(): boolean {
    return pendingSteers(this.state).length > 0
      || DeferredStallInput.actionableMessages(this.state).length > 0;
  }
}
