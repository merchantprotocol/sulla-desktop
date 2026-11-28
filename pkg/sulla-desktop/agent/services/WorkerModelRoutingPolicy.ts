// SPDX-License-Identifier: GPL-2.0-or-later
import { ProviderCliBridgeFailurePolicy } from '../../vault-broker/providerCliBridge';
import { VaultBrokerError } from '../../vault-broker/VaultBrokerError';
import { InfrastructureFailure } from '../languagemodels/providerRecovery';

/** The account authority could not be read right now; the approved account is unknown, not changed. */
export class AccountAuthorityUnavailable extends InfrastructureFailure {}

/** A timed route read must remain distinct from a catalog outage so it cannot be retried forever. */
export class WorkerModelRoutingTimeoutError extends Error {
  readonly timedOut = true;

  constructor(readonly stage: string, readonly timeoutMs: number) {
    super('Worker model routing timed out at ' + stage + ' after ' + timeoutMs + ' ms.');
    this.name = 'WorkerModelRoutingTimeoutError';
  }
}

/** Shared wait and account-authority policy for worker route resolution. */
export class WorkerModelRoutingPolicy {
  static stopError(): DOMException {
    return new DOMException('Worker model route wait stopped', 'AbortError');
  }

  static pause(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(this.stopError()); return; }
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(); };
      const abort = () => { clearTimeout(timer); reject(this.stopError()); };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  static isAccountTemporarilyUnavailable(error: unknown): boolean {
    if (error instanceof AccountAuthorityUnavailable) return true;
    if (error instanceof VaultBrokerError && (error.status === 423 || error.code === 'vault_locked')) return true;
    return ProviderCliBridgeFailurePolicy.classifyProviderBridgeFailure(error, 'account').transient;
  }

  static isConfirmedAccountRefusal(error: unknown): boolean {
    if (error instanceof InfrastructureFailure) return true;
    if (error instanceof VaultBrokerError) return error.status === 404;
    return error instanceof Error && /^No local vault account is configured for /.test(error.message);
  }
}

export function isWorkerAccountTemporarilyUnavailable(error: unknown): boolean {
  return WorkerModelRoutingPolicy.isAccountTemporarilyUnavailable(error);
}
