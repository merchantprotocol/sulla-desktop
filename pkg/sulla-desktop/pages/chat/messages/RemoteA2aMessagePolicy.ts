// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message } from '../models/Message';

/**
 * Recognises cross-Desktop agent messages (an inbound direct message, or the
 * hop-limit stop of its thread). Their text lives in `metadata`, not in
 * `message.text`, and they are addressed to the human's agent, so they are
 * shown as an A2A card at every reporting level instead of as a debug-level
 * local channel event or an empty "Received" trace row.
 */
export class RemoteA2aMessagePolicy {
  isRemoteA2a(message: Message): boolean {
    return !!(message.metadata?.remoteA2a || message.metadata?.remoteA2aStop);
  }
}
