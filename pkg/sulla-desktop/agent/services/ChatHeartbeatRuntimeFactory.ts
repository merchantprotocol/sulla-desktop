// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { normalizeChatHeartbeatConfig } from '@pkg/shared/chatHeartbeat';

import type { ChatHeartbeatRegistration, ChatHeartbeatRuntime } from './ChatHeartbeatScheduler';

/** Builds the default runtime state. */
export class ChatHeartbeatRuntimeFactory {
  create(input: ChatHeartbeatRegistration): ChatHeartbeatRuntime {
    return {
      threadId: input.threadId, channel: input.channel, config: normalizeChatHeartbeatConfig(input.config),
      busy: false, pending: false, paused: false, nextAt: null, timer: null, delivering: false, watchdog: null,
      idleSince: null, startedAt: null, expiresAt: null, expiryTimer: null, expirationPending: false,
      expiring: false, pendingFinalBeat: null, finalDeliveryInFlight: false, generation: 0,
    };
  }

}
