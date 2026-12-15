// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FileQuotaGateStore } from './FileQuotaGateStore';
import { ProviderQuotaGate } from './ProviderQuotaGate';

import type { ProviderQuotaGateDeps } from './ProviderQuotaGate';

/**
 * Owns the one ProviderQuotaGate per process, so every launcher, retry path
 * and wake shares the same waits. Configure it once at startup with the data
 * directory; anything that asks earlier gets the same instance.
 */
export class ProviderQuotaGateHolder {
  private static instance: ProviderQuotaGate | undefined;
  /** True once a caller supplied a store; false for the in-memory fallback from shared(). */
  private static persistent = false;

  /**
   * Creates the shared gate with these dependencies and starts loading saved
   * waits. If shared() already created an in-memory gate, that gate adopts
   * the given store so live waits and listeners are kept and nothing is lost.
   * Otherwise a second call returns the existing gate unchanged.
   */
  static configure(deps: ProviderQuotaGateDeps = {}): ProviderQuotaGate {
    if (!this.instance) {
      this.instance = new ProviderQuotaGate(deps);
      this.persistent = deps.store !== undefined;
      void this.instance.init();
    } else if (!this.persistent && deps.store) {
      this.persistent = true;
      void this.instance.adoptStore(deps.store);
    }
    return this.instance;
  }

  /** The shared gate, persisted as JSON in the given directory. */
  static configureForDirectory(directory: string, deps: Omit<ProviderQuotaGateDeps, 'store'> = {}): ProviderQuotaGate {
    return this.configure({ ...deps, store: new FileQuotaGateStore(directory) });
  }

  /** The shared gate; an in-memory one if startup hasn't configured it yet. */
  static shared(): ProviderQuotaGate {
    return this.instance ?? this.configure();
  }

  /** Drops the shared gate (tests and shutdown). */
  static reset(): void {
    this.instance?.dispose();
    this.instance = undefined;
    this.persistent = false;
  }
}
