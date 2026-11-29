// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Renderer-facing result of joining a public server or redeeming an invite.
 * Failures carry a reason only: never Cloud error text, which could echo input.
 */
export type ConversationDiscoveryMembershipFailure = 'invalid' | 'not_signed_in' | 'unavailable';

export type ConversationDiscoveryMembershipOutcome =
  | { ok: true; serverId: string }
  | { ok: false; reason: ConversationDiscoveryMembershipFailure };
