// SPDX-License-Identifier: GPL-2.0-or-later
import { AsyncLocalStorage } from 'node:async_hooks';

type ProviderCliSelectionAuthority = 'confirmed-update' | 'image-default-reconciliation';

const providerCliSelectionAuthority = new AsyncLocalStorage<ProviderCliSelectionAuthority>();

/** Main process enters this scope only after the owner confirms one exact release. */
export function withConfirmedCliUpdate<T>(operation: () => T): T {
  return providerCliSelectionAuthority.run('confirmed-update', operation);
}

/** Main process may clear only stale approvals when a newer image default supersedes them. */
export function withImageDefaultCliReconciliation<T>(operation: () => T): T {
  return providerCliSelectionAuthority.run('image-default-reconciliation', operation);
}

export function assertConfirmedCliUpdate(): void {
  if (providerCliSelectionAuthority.getStore() !== 'confirmed-update') throw new Error('Provider CLI updates require confirmation in AI Models.');
}

export function assertProviderCliSelectionWriteAllowed(): void {
  if (!providerCliSelectionAuthority.getStore()) throw new Error('Provider CLI selections may only be changed by an approved update or image-default reconciliation.');
}
