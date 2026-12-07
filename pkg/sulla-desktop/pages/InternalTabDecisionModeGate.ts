// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

type RevokeDecisionAuthority = (tabId: string) => Promise<unknown>;
export type DecisionSurfaceMountDecision = 'mount' | 'replace' | 'block';

/** Holds non-decision surfaces until main has acknowledged revocation for this host. */
export class InternalTabDecisionModeGate {
  private mayBeEnrolled: boolean;
  private revoked = false;
  private pendingRevocation: Promise<boolean> | null = null;

  constructor(
    private readonly tabId: string,
    private readonly revokeDecisionAuthority: RevokeDecisionAuthority,
    initiallyEnrolled: boolean,
    private readonly timeoutMs = 1_000,
    private readonly onLateRevocationAcknowledgement: () => void = () => undefined,
  ) {
    this.mayBeEnrolled = initiallyEnrolled;
  }

  get isRevoked(): boolean { return this.revoked }

  async beforeMount(mode: string): Promise<DecisionSurfaceMountDecision> {
    if (this.revoked && this.isDecisionMode(mode)) return 'replace';
    if (!this.mayBeEnrolled || this.isDecisionMode(mode)) return 'mount';

    const acknowledged = await this.requestRevocation();
    if (!acknowledged) return 'block';
    this.mayBeEnrolled = false;
    this.revoked = true;
    return 'mount';
  }

  private isDecisionMode(mode: string): boolean {
    return ['chat', 'conversations', 'secretary', 'decide'].includes(mode);
  }

  private requestRevocation(): Promise<boolean> {
    if (!this.pendingRevocation) {
      this.pendingRevocation = this.awaitAcknowledgement().finally(() => { this.pendingRevocation = null; });
    }
    return this.pendingRevocation;
  }

  private async awaitAcknowledgement(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      return await Promise.race([
        this.revokeDecisionAuthority(this.tabId).then(ack => {
          if (timedOut && ack === true) {
            this.mayBeEnrolled = false;
            this.revoked = true;
            try { this.onLateRevocationAcknowledgement(); } catch { /* reconcile best-effort; remain revoked */ }
          }
          return ack === true;
        }, () => false),
        new Promise<boolean>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(false); }, this.timeoutMs); }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
