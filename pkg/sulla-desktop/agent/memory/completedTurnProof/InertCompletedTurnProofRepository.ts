// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  CompletedTurnProofIdentity,
  CompletedTurnProofRepositoryPort,
  VerifiedCompletedTurnProof,
} from './CompletedTurnProofContracts';

/**
 * Safe default until a server-owned producer persists an atomic completion
 * receipt. It deliberately cannot accept offers or manufacture success.
 */
export class InertCompletedTurnProofRepository implements CompletedTurnProofRepositoryPort {
  async resolve(_identity: CompletedTurnProofIdentity, _signal?: AbortSignal): Promise<VerifiedCompletedTurnProof | null> {
    return null;
  }
}
