// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DomainWriterIdentity, type SubconsciousIdentityCandidate } from './DomainWriterIdentity';

export type { SubconsciousIdentityCandidate } from './DomainWriterIdentity';

export interface SubconsciousAgentCandidate extends SubconsciousIdentityCandidate {
  /** Projected config.type used by IPC responses (e.g. AgentDefinitionResponse) that omit raw config. */
  type?: string | null;
}

/**
 * Pure OOP filter identifying internal subconscious agent definitions.
 *
 * Delegates exclusively to `DomainWriterIdentity.isInternalSubconscious`
 * (never keying on raw `model_slot === 'subconscious'`) so legacy user rows
 * stamped by migration 0137 are never hidden or misrouted.
 *
 * Zero Node/DB imports so agent, main, and renderer bundles can share it safely.
 */
export class SubconsciousAgentFilter {
  isInternalSubconscious(candidate: SubconsciousAgentCandidate | null | undefined): boolean {
    if (!candidate) return false;
    if (DomainWriterIdentity.isInternalSubconscious(candidate)) return true;
    if (candidate.config === undefined && typeof candidate.type === 'string') {
      return DomainWriterIdentity.isInternalSubconscious({
        slug:       candidate.slug,
        is_builtin: candidate.is_builtin,
        isBuiltin:  candidate.isBuiltin,
        config:     { type: candidate.type },
      });
    }
    return false;
  }

  excludeInternalSubconscious<T extends SubconsciousAgentCandidate>(defs: readonly T[]): T[] {
    return defs.filter(def => !this.isInternalSubconscious(def));
  }
}
