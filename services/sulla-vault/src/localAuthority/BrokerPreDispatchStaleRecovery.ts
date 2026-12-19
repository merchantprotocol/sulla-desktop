// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { LocalVaultError } from './LocalVaultError.js';

/**
 * One prepare-and-dispatch pass of a broker call. It records whether the
 * caller has handed the request to the upstream client and which
 * stale_credential_cache error, if any, was raised by the per-attempt
 * pre-dispatch check (which runs before that attempt opens any request).
 */
export class BrokerDispatchAttempt {
  private sendStarted = false;
  private stalePreDispatchError: unknown = undefined;

  /** Call immediately before handing the prepared request to the upstream client. */
  markSending(): void {
    this.sendStarted = true;
  }

  /**
   * Wrap the upstream client's per-attempt `beforeAttempt` check. A stale
   * error thrown here is remembered: it proves the attempt that raised it
   * created no upstream request, so no credential bytes left the Vault for it.
   */
  guardBeforeAttempt(check: () => void): () => void {
    return () => {
      try {
        check();
      } catch (error) {
        if (BrokerDispatchAttempt.isStaleCredentialCache(error)) this.stalePreDispatchError = error;
        throw error;
      }
    };
  }

  /**
   * True only for a generation-stale credential failure raised before any
   * upstream request of the failing attempt was created: either before the
   * request reached the upstream client at all, or by the exact error the
   * pre-attempt guard threw. Every other failure (deny, lock, profile switch,
   * upstream, abort, or a stale seen after dispatch) is not eligible.
   */
  failedBeforeDispatch(error: unknown): boolean {
    if (!BrokerDispatchAttempt.isStaleCredentialCache(error)) return false;
    return !this.sendStarted || error === this.stalePreDispatchError;
  }

  static isStaleCredentialCache(error: unknown): boolean {
    return error instanceof LocalVaultError && error.code === 'stale_credential_cache';
  }
}

/**
 * Bounded recovery for a broker call whose prepared credential context went
 * generation-stale before dispatch because an unrelated Vault transaction
 * invalidated the credential cache. It re-runs the whole prepare-and-dispatch
 * pass at most once. The re-run re-evaluates policy, authority, approvals and
 * AI Access from scratch; before it starts, the vault authority generation and
 * profile observed when the call began must still be current, so a lock or
 * profile switch fails closed rather than being re-prepared under new custody.
 */
export class BrokerPreDispatchStaleRecovery {
  private static readonly MAX_REPREPARES = 1;

  private readonly authorityGeneration: number;
  private readonly profile: LocalAuthorityHost['profileContext'];
  private reprepares = 0;

  constructor(private readonly host: LocalAuthorityHost) {
    this.authorityGeneration = host.generation;
    this.profile = host.profileContext;
  }

  async run<T>(pass: (attempt: BrokerDispatchAttempt) => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (;;) {
      const attempt = new BrokerDispatchAttempt();
      try {
        return await pass(attempt);
      } catch (error) {
        if (!this.mayReprepare(attempt, error, signal)) throw error;
        this.reprepares++;
        // Custody fence: only cache-generation staleness is recoverable. A lock
        // or profile change since the call began throws here and fails closed.
        this.host.requireGeneration(this.authorityGeneration);
        this.host.assertProfileCurrent(this.profile.profileId, this.profile.generation);
      }
    }
  }

  private mayReprepare(attempt: BrokerDispatchAttempt, error: unknown, signal?: AbortSignal): boolean {
    if (this.reprepares >= BrokerPreDispatchStaleRecovery.MAX_REPREPARES) return false;
    if (signal?.aborted) return false;
    return attempt.failedBeforeDispatch(error);
  }
}
