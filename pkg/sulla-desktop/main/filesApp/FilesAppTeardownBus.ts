// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { FilesAppSessionRevokedEvent } from '@pkg/shared/filesAppBridge';

export type FilesAppTeardownReason = FilesAppSessionRevokedEvent['reason'] | 'vault-locked';

export type FilesAppTeardownListener = (reason: FilesAppTeardownReason) => void;

/**
 * Lightweight main-process pub/sub bus used to tear down active Files App
 * sessions when Cloud sign-out, authority changes, or vault locks occur,
 * without creating circular imports between lifecycle modules and Files IPC.
 */
export class FilesAppTeardownBus {
  private static instance: FilesAppTeardownBus | null = null;
  private readonly listeners = new Set<FilesAppTeardownListener>();

  static getInstance(): FilesAppTeardownBus {
    if (!FilesAppTeardownBus.instance) {
      FilesAppTeardownBus.instance = new FilesAppTeardownBus();
    }

    return FilesAppTeardownBus.instance;
  }

  static toSessionRevokeReason(reason: FilesAppTeardownReason): FilesAppSessionRevokedEvent['reason'] {
    return reason === 'vault-locked' ? 'authority-changed' : reason;
  }

  subscribe(listener: FilesAppTeardownListener): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(reason: FilesAppTeardownReason): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(reason);
      } catch {
        // Teardown observers must never prevent remaining listeners from running.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export function getFilesAppTeardownBus(): FilesAppTeardownBus {
  return FilesAppTeardownBus.getInstance();
}
