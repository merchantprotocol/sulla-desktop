// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type NetworkTrustDecision = 'trusted' | 'not-now' | 'public';

export interface NetworkTrustQuestion {
  key: string;
  displayName: string | null;
  subnet: string;
}

export interface NetworkTrustAnswer {
  key: string;
  decision: NetworkTrustDecision;
}

export interface NetworkTrustAnswerResult {
  ok: boolean;
}

export interface NetworkTrustNetwork {
  key: string;
  decision: NetworkTrustDecision;
  displayName: string | null;
  subnet: string;
}

/** Typed main/renderer IPC names for the one-time network trust prompt. */
export const NetworkTrustChannels = {
  question: 'mac-link:network-trust-question',
  answer: 'mac-link:network-trust-answer',
  networks: 'mac-link:network-trust-networks',
  setDecision: 'mac-link:network-trust-set-decision',
  forget: 'mac-link:network-trust-forget',
} as const;
