// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  CompletedTurnProofIdentity,
  CompletedTurnProofRepositoryPort,
  CompletedTurnProofResolution,
} from './CompletedTurnProofContracts';

/**
 * Safe default until a canonical server-owned producer and durable receipt
 * reader exist. It deliberately cannot accept offers or manufacture success.
 */
export class InertCompletedTurnProofRepository implements CompletedTurnProofRepositoryPort {
  async resolve(
    _identity: CompletedTurnProofIdentity,
    _signal?: AbortSignal,
  ): Promise<CompletedTurnProofResolution> {
    return Object.freeze({ ok: false, code: 'not_configured' });
  }
}
