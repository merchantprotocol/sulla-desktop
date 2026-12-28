// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Decides whether an agent-opened chat tab comes to the front.
 *
 * Agent tabs open in the background. The only way an agent gets a focused tab
 * is an explicit `foreground: { reason }` request, and the fleet-wide
 * AgentForegroundTabLease grants at most one at a time. Model input never sets
 * focus directly: this policy is the single place that turns a request into
 * `focus: true`, and only on a granted lease. A refused request never fails
 * the call; the tab opens in the background and the outcome says why.
 */

import { AgentForegroundTabLeaseRegistry, type AgentForegroundTabLease } from './AgentForegroundTabLease';

/** What happened to a foreground request; recorded on the task and returned to the caller. */
export interface AgentTabForegroundOutcome {
  granted:   boolean;
  reason:    string;
  refusal?:  'reason_required' | 'cap_reached';
  message:   string;
  decidedAt: number;
}

export interface AgentTabPlacement {
  focus:       boolean;
  /** Present only when the caller asked for the foreground. */
  foreground?: AgentTabForegroundOutcome;
}

export interface AgentTabPlacementRequest {
  /** Lease holder: the job that owns the tab, so its return/stop releases it. */
  holderId:   string;
  /** Renderer tab handle (the chat tab's contract id). */
  tabId:      string;
  /** Raw `foreground` tool input; undefined/null means "background" (the default). */
  foreground: unknown;
}

export class AgentTabForegroundPolicy {
  constructor(
    private readonly lease: () => AgentForegroundTabLease = () => AgentForegroundTabLeaseRegistry.get(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  /**
   * Normalize the accepted request shapes into one raw request:
   * `foreground: {reason}` (canonical), `foregroundReason: "<reason>"` (shorthand),
   * and legacy `focus: true`, which is a reason-less request (refused, background).
   */
  static fromToolInput(input: { foreground?: unknown; foregroundReason?: unknown; focus?: unknown } | undefined): unknown {
    if (!input) return undefined;
    if (AgentTabForegroundPolicy.requested(input.foreground)) return input.foreground;
    // An explicit shorthand, even blank, is a foreground request (refused as reason_required), matching BrowserTabForegroundPolicy.
    if (typeof input.foregroundReason === 'string') return { reason: input.foregroundReason };
    if (input.focus === true) return { reason: '' };
    return undefined;
  }

  /** True when the tool input carries a foreground request at all (even an invalid one). */
  static requested(foreground: unknown): boolean {
    return foreground !== undefined && foreground !== null && foreground !== false;
  }

  /** The requested reason, or '' when the request has none (the lease then refuses it). */
  static reasonOf(foreground: unknown): string {
    if (typeof foreground === 'string') return foreground.trim();
    if (!foreground || typeof foreground !== 'object') return '';
    const reason = (foreground as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason.trim() : '';
  }

  place(request: AgentTabPlacementRequest): AgentTabPlacement {
    if (!AgentTabForegroundPolicy.requested(request.foreground)) return { focus: false };

    const reason = AgentTabForegroundPolicy.reasonOf(request.foreground);
    const decision = this.lease().request({ holderId: request.holderId, tabId: request.tabId, reason });
    const decidedAt = this.now();
    if (decision.granted) {
      return {
        focus:      true,
        foreground: { granted: true, reason, message: 'Foreground granted: this tab is the one agent foreground tab.', decidedAt },
      };
    }
    return {
      focus:      false,
      foreground: { granted: false, reason, refusal: decision.refusal, message: decision.message, decidedAt },
    };
  }

  /** Give the slot back when a granted tab never opened. */
  release(holderId: string): void {
    this.lease().releaseHolder(holderId);
  }
}
