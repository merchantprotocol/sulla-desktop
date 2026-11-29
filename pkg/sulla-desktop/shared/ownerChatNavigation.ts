// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const OWNER_CHAT_OPEN_CHANNEL = 'internal-tab-view:open-owner-chat';
export const OWNER_CHAT_REQUEST_CHANNEL = 'internal-tab-view:owner-chat-request';
export const OWNER_CHAT_ACK_CHANNEL = 'internal-tab-view:owner-chat-ack';

export interface OwnerChatNavigationInput {
  conversationId: string;
  title: string;
}

export interface OwnerChatNavigationRequest extends OwnerChatNavigationInput {
  requestId: string;
}

export type OwnerChatNavigationResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'archived' | 'failed' };

export interface OwnerChatNavigationAcknowledgement {
  requestId: string;
  result: OwnerChatNavigationResult;
}
