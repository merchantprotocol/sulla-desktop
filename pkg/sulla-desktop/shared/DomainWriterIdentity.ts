// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SubconsciousIdentityCandidate {
  slug?:       string | null;
  is_builtin?: boolean | number | null;
  isBuiltin?:  boolean | number | null;
  config?:     { type?: unknown } | Record<string, unknown> | null;
}

/**
 * Shared identity constants and explicit internal-subconscious predicate for the
 * singleton domain memory writer agent.
 *
 * Pure module (zero Node/DB imports) so agent, main, and renderer code all share
 * one source of truth without pulling server dependencies into the UI bundle.
 */
export class DomainWriterIdentity {
  static readonly SLUG = 'domain-memory-writer' as const;
  static readonly OWNER_THREAD_ID = 'domain-memory-writer' as const;
  static readonly JOB_ID = 'domain-memory-writer' as const;
  static readonly TASK_INDEX = 0 as const;
  static readonly THREAD_PREFIX = 'memory-writer:' as const;
  static readonly CONFIG_TYPE = 'subconscious' as const;

  /**
   * Identifies internal subconscious agent definitions via explicit structural
   * markers rather than raw `model_slot === 'subconscious'`, so legacy user rows
   * that received a stale `model_slot` from migration 0137 are never hidden or
   * silently re-routed.
   */
  static isInternalSubconscious(candidate: SubconsciousIdentityCandidate | null | undefined): boolean {
    if (!candidate) return false;
    if (candidate.slug === DomainWriterIdentity.SLUG) return true;
    const isBuiltin = Boolean(candidate.is_builtin ?? candidate.isBuiltin);
    const configType = candidate.config && typeof candidate.config === 'object'
      ? (candidate.config as { type?: unknown }).type
      : undefined;
    return isBuiltin && configType === DomainWriterIdentity.CONFIG_TYPE;
  }

  static isWriterThreadId(threadId: unknown): threadId is string {
    return typeof threadId === 'string' && threadId.startsWith(DomainWriterIdentity.THREAD_PREFIX);
  }
}
