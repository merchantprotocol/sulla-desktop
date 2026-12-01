// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Server presence leases (sulla-workers CLOUD-3): while a server is open and the window has focus, Desktop
 * renews one lease with PUT /conversation-servers/:serverId/presence about every 30 s; Cloud expires it 90 s
 * after the last renewal. Responses carry aggregate counts only, never identities.
 */
export type ConversationServerPresenceRequest = { serverId: string; leaseId: string };

/**
 * Renderer-facing heartbeat result. Failures carry a reason only:
 * - `unsupported`: this Cloud has no presence route, or the server is hidden from the caller (404);
 * - `forbidden`: the viewer is not a member (403), so their presence is not counted;
 * - `signed_out`: no Cloud session (401 or not signed in);
 * - `unavailable`: transient (presence object down, 5xx, network); try again on the next tick.
 */
export type ConversationServerPresenceFailure = 'unsupported' | 'forbidden' | 'signed_out' | 'unavailable' | 'invalid';

export type ConversationServerPresenceOutcome =
  | { ok: true; renewIntervalSeconds: number | null }
  | { ok: false; reason: ConversationServerPresenceFailure };

/** Cloud's lease-id rule: 8-64 of A-Z a-z 0-9 _ -. */
export class ConversationServerPresenceLeaseRule {
  private static readonly PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

  accepts(value: unknown): value is string {
    return typeof value === 'string' && ConversationServerPresenceLeaseRule.PATTERN.test(value);
  }
}
