// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { OwnerChatNavigationInput, OwnerChatNavigationResult } from '@pkg/shared/ownerChatNavigation';
import { OWNER_CHAT_OPEN_CHANNEL } from '@pkg/shared/ownerChatNavigation';

/** Renderer-side request client for switching the owner window to a chat. */
export class OwnerChatNavigationClient {
  constructor(private readonly invoke: (channel: typeof OWNER_CHAT_OPEN_CHANNEL, request: OwnerChatNavigationInput) => Promise<unknown>) {}

  async open(conversationId: string, title: string): Promise<OwnerChatNavigationResult> {
    if (!conversationId.trim() || conversationId.length > 2_048 || title.length > 512) return { ok: false, reason: 'failed' };
    try {
      const result = await this.invoke(OWNER_CHAT_OPEN_CHANNEL, { conversationId: conversationId.trim(), title });
      return this.parseResult(result) ?? { ok: false, reason: 'failed' };
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }

  private parseResult(value: unknown): OwnerChatNavigationResult | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = value as Record<string, unknown>;
    if (result.ok === true && Object.keys(result).length === 1) return { ok: true };
    if (result.ok === false && ['missing', 'archived', 'failed'].includes(String(result.reason)) && Object.keys(result).length === 2) {
      return { ok: false, reason: result.reason as 'missing' | 'archived' | 'failed' };
    }
    return null;
  }
}
