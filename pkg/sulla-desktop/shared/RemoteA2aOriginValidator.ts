// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aInboundOrigin, ChannelName } from './conversationServerA2a';

/** One validator for remote-A2A origin metadata accepted by both backend and renderer boundaries. */
export class RemoteA2aOriginValidator {
  validate(input: unknown): A2aInboundOrigin | undefined {
    if (input === undefined || input === null) return undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid remote A2A origin');
    const value = input as Record<string, unknown>;
    const channel = value.channel;
    if (channel !== 'slack' && channel !== 'discord' && channel !== 'teams' && channel !== 'email') {
      throw new Error('Invalid remote A2A origin channel');
    }
    if (value.trustLevel !== 'directive' && value.trustLevel !== 'information_only') {
      throw new Error('Invalid remote A2A origin trustLevel');
    }
    return {
      channel: channel as ChannelName,
      workspaceId: this.requiredText(value, 'workspaceId'),
      conversationId: this.requiredText(value, 'conversationId'),
      threadKey: this.requiredText(value, 'threadKey'),
      eventId: this.requiredText(value, 'eventId'),
      senderId: this.requiredText(value, 'senderId'),
      trustLevel: value.trustLevel,
    };
  }

  private requiredText(source: Record<string, unknown>, field: string, maxLength = 256): string {
    const candidate = source[field];
    if (typeof candidate !== 'string' || !candidate.trim() || candidate.length > maxLength) {
      throw new Error(`Invalid remote A2A origin ${field}`);
    }
    return candidate;
  }
}
