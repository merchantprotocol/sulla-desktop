// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Callback invoked when a Birch OAuth account is disconnected or revoked so
 * downstream Birch MCP session caches can tear down without coupling OAuth
 * provider code directly to the Birch MCP client module.
 */
export type BirchTeardownHandler = (accountId: string) => Promise<void> | void;

export class BirchTeardownRegistry {
  private readonly handlers = new Set<BirchTeardownHandler>();

  register(handler: BirchTeardownHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  async teardown(accountId: string): Promise<void> {
    for (const handler of [...this.handlers]) {
      try {
        await handler(accountId);
      } catch (err) {
        console.warn(`[BirchTeardownRegistry] Teardown handler failed for account "${ accountId }" (non-fatal):`, err);
      }
    }
  }
}

export const birchTeardownRegistry = new BirchTeardownRegistry();
