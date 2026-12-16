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
/** Port: whether child completions for a thread still sit in its completion inbox. */
export interface PendingCompletionInbox {
  hasQueued(channel: string, threadId: string): boolean;
}

export class DelegatedPendingInputProbe {
  /**
   * With an inbox, a wake latched for completions that are still queued (the
   * handoff released the waiter before injecting them, e.g. no live state) is
   * honoured too: the next turn takes them.
   */
  constructor(
    private readonly state: { messages: any[] },
    private readonly inbox?: { port: PendingCompletionInbox; channel: string; threadId: string },
  ) {}

  hasUnreadInput(): boolean {
    return pendingSteers(this.state).length > 0
      || DeferredStallInput.actionableMessages(this.state).length > 0
      || this.inbox?.port.hasQueued(this.inbox.channel, this.inbox.threadId) === true;
  }
}
