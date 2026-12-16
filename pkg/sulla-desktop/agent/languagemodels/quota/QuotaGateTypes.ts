// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type QuotaGateBlockKind = 'quota' | 'rate_limit';

/**
 * One provider/account's limit state. Persisted as-is, so it holds only the
 * provider id, an opaque hashed account reference, times, counters and short
 * provider codes; never a credential, account name or free provider text.
 */
export interface QuotaGateEntry {
  providerId:   string;
  /** Hashed account reference; absent for the provider-wide key. */
  accountRef?:  string;
  kind:         QuotaGateBlockKind;
  /** Short provider code such as `usage_limit_reached`; never free text. */
  code?:        string;
  /** Wall-clock epoch ms when the wait ends. */
  untilMs:      number;
  /** Consecutive failed attempts, for the shared exponential backoff. */
  attempts:     number;
  /** Wall-clock epoch ms when this block episode began. */
  sinceMs:      number;
  /** True when the provider named the reset time (no backoff guessing). */
  providerReset: boolean;
  /** The plan doesn't include this provider at all (`usage_not_included`). */
  notIncluded?: boolean;
}

export type QuotaGateDecision =
  | { blocked: false }
  | {
    blocked:     true;
    kind:        QuotaGateBlockKind;
    untilMs:     number;
    /** Plain text, e.g. "waiting for Codex quota reset at Thu Dec 18, 9:12 AM". */
    reason:      string;
    providerId:  string;
    /** Opaque hashed provider/account identity; never a credential or account name. */
    accountRef?: string;
    /** This block is a transient half-open probe lease, not a new quota episode. */
    probeInProgress?: true;
  };

export type QuotaGateClearCause = 'expired' | 'success' | 'human';

export type QuotaGateEvent =
  | {
    type:        'blocked' | 'updated';
    providerId:  string;
    accountRef?: string;
    kind:        QuotaGateBlockKind;
    untilMs:     number;
    reason:      string;
  }
  | {
    type:        'cleared';
    providerId:  string;
    accountRef?: string;
    cause:       QuotaGateClearCause;
  };

export type QuotaGateListener = (event: QuotaGateEvent) => void;

/** A short-lived in-memory lease permitting one half-open provider/account probe. */
export interface QuotaGateProbeLease {
  token:       symbol;
  providerId:  string;
  accountRef?: string;
  kind:        QuotaGateBlockKind;
  untilMs:     number;
}

export interface QuotaGateAdmission {
  decision:   QuotaGateDecision;
  probeLease?: QuotaGateProbeLease;
}

/** What a provider failure means for the gate. */
export interface QuotaFailureClass {
  kind:               QuotaGateBlockKind;
  code?:              string;
  /** Provider-named quota reset in seconds (>0, clamped). */
  resetSeconds?:      number;
  /** Provider-named short retry-after in seconds (rate limits). */
  retryAfterSeconds?: number;
  notIncluded:        boolean;
}
