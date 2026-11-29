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

/**
 * Exact server-id rule shared by the IPC boundary and the Cloud client: 1-200
 * URL-unreserved characters, checked as given (never trimmed or normalized).
 */
export class ConversationServerIdRule {
  private static readonly PATTERN = /^[A-Za-z0-9._~-]{1,200}$/;

  accepts(value: unknown): value is string {
    return typeof value === 'string' && ConversationServerIdRule.PATTERN.test(value);
  }
}
