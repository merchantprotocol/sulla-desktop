// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * One app-wide schedule that re-signs the short-lived capability of every open
 * agent container lifecycle.
 *
 * Why a TTL is still needed at all: launcher capabilities are verified offline
 * (signature + `exp`) by the Desktop tool API, so `exp` is what kills a copied
 * token after its container is gone even if Desktop crashed before it could
 * revoke the session. Lifecycle close still revokes the session and lease at
 * once. What this replaces is the per-agent `setInterval`: there is a single
 * timer, it exists only while at least one lifecycle is registered, and each
 * sweep renews with bounded concurrency so 150 agents never spawn 150 guest
 * commands at once. A lifecycle whose renewal is still in flight is skipped.
 */

export interface AgentCapabilityRenewal {
  /** Re-sign the lifecycle's capability; reject when its session is no longer live. */
  renew(): Promise<void>;
  /** Called once when `renew` rejects; the lifecycle ends itself. */
  failed(error: unknown): void;
}

export interface RenewalClock {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export class SystemRenewalClock implements RenewalClock {
  setInterval(callback: () => void, ms: number): unknown {
    const handle = setInterval(callback, ms);
    handle.unref?.();
    return handle;
  }

  clearInterval(handle: unknown): void { clearInterval(handle as ReturnType<typeof setInterval>) }
}

export class AgentCapabilityRenewalSchedule {
  private readonly renewals = new Set<AgentCapabilityRenewal>();
  private readonly inFlight = new Set<AgentCapabilityRenewal>();
  private handle: unknown;

  constructor(
    /** Must stay well under the capability TTL so a token is re-signed before it expires. */
    private readonly intervalMs: number,
    private readonly clock: RenewalClock = new SystemRenewalClock(),
    private readonly concurrency = 8,
  ) {}

  get size(): number { return this.renewals.size }

  /** Register an open lifecycle. Returns the unregister function (call it from close). */
  register(renewal: AgentCapabilityRenewal): () => void {
    this.renewals.add(renewal);
    if (this.handle === undefined) this.handle = this.clock.setInterval(() => { void this.sweep() }, this.intervalMs);
    return () => {
      if (!this.renewals.delete(renewal)) return;
      if (this.renewals.size === 0 && this.handle !== undefined) {
        this.clock.clearInterval(this.handle);
        this.handle = undefined;
      }
    };
  }

  /** Renew every registered lifecycle once; exposed for the timer and for tests. */
  async sweep(): Promise<void> {
    const queue = [...this.renewals].filter(renewal => !this.inFlight.has(renewal));
    const worker = async() => {
      for (let renewal = queue.shift(); renewal; renewal = queue.shift()) {
        if (!this.renewals.has(renewal)) continue;
        this.inFlight.add(renewal);
        try {
          await renewal.renew();
        } catch (error) {
          if (this.renewals.has(renewal)) {
            try { renewal.failed(error) } catch { /* the lifecycle is already unwinding */ }
          }
        } finally {
          this.inFlight.delete(renewal);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, worker));
  }
}
