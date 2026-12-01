// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PLUGIN_BRIDGE_LIMITS } from '@pkg/shared/plugins/PluginBridgeProtocol';

export type RateDecision = 'allow' | 'rate_limited' | 'flood';

export interface RateLimits {
  readonly requestsPerSecond: number;
  readonly burst:             number;
  readonly floodRequests:     number;
  readonly floodWindowMs:     number;
}

/**
 * Per-view request budget: a token bucket (rate/s, burst) answers
 * `rate_limited`, and more than `floodRequests` arrivals (served or not)
 * inside `floodWindowMs` is a flood, which kills the view.
 */
export class PluginRequestRateLimiter {
  private tokens: number;
  private refilledAt: number;
  private readonly arrivals: number[] = [];

  constructor(
    private readonly now: () => number,
    private readonly limits: RateLimits = PLUGIN_BRIDGE_LIMITS,
  ) {
    this.tokens = limits.burst;
    this.refilledAt = now();
  }

  take(): RateDecision {
    const now = this.now();
    this.arrivals.push(now);
    while (this.arrivals.length && this.arrivals[0] <= now - this.limits.floodWindowMs) this.arrivals.shift();
    if (this.arrivals.length > this.limits.floodRequests) return 'flood';

    const elapsed = Math.max(0, now - this.refilledAt);
    this.tokens = Math.min(this.limits.burst, this.tokens + (elapsed / 1000) * this.limits.requestsPerSecond);
    this.refilledAt = now;
    if (this.tokens < 1) return 'rate_limited';
    this.tokens -= 1;

    return 'allow';
  }
}
