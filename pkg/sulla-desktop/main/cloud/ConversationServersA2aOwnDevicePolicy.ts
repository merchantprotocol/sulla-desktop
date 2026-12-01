// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationServersA2aLocalRegistrationLookup,
  ConversationServersA2aMessage,
} from './ConversationServersA2aListener';

/** Retryable: the registrar has not loaded its snapshot, so "not mine" cannot be decided yet. */
export class ConversationServersA2aRegistrarNotReadyError extends Error {
  constructor() {
    super('The local A2A registrar is not ready');
    this.name = 'ConversationServersA2aRegistrarNotReadyError';
  }
}

/**
 * Decides whether an a2a message authored on this device is also delivered to its recipient.
 * The listener always records the sender's own echo first; this only answers "does a local
 * recipient also execute it?".
 */
export interface ConversationServersA2aOwnDevicePolicy {
  deliversOwnDeviceMessage(message: ConversationServersA2aMessage): Promise<boolean>;
}

/** v1 channel rule (CROSS-DESKTOP-A2A-CONTRACT): a message from this device is only a self-echo. */
export class ConversationServersA2aEchoOnlyPolicy implements ConversationServersA2aOwnDevicePolicy {
  async deliversOwnDeviceMessage(): Promise<boolean> {
    return false;
  }
}

/**
 * Agent DM rule (AGENT-DMS-CONTRACT, 2026-11-30 3:43 PM): a DM from this device executes for its
 * recipient when the recipient is a different registration that is local to this device, so two
 * agents on the same Mac can DM each other. Anything else stays a skipped self-echo.
 */
export class ConversationAgentDmSameDevicePolicy implements ConversationServersA2aOwnDevicePolicy {
  constructor(private readonly localRegistrations: ConversationServersA2aLocalRegistrationLookup) {}

  async deliversOwnDeviceMessage(message: ConversationServersA2aMessage): Promise<boolean> {
    const recipientId = message.recipientAgentId;
    if (typeof recipientId !== 'string' || !recipientId.trim()) return false;
    if (recipientId === message.authorAgentId) return false;
    const result = await this.localRegistrations.lookup(recipientId);
    if (result.status === 'not_ready') throw new ConversationServersA2aRegistrarNotReadyError();
    return result.status === 'mine';
  }
}
