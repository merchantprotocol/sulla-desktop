// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerA2aThreadLedgerRepository } from '../../agent/services/ConversationServerA2aCursorRepository';

/** Main-process-owned handoff so the listener and sender share the ledger's in-process lock. */
export class ConversationServerA2aThreadLedgerProvider {
  private ledger: ConversationServerA2aThreadLedgerRepository | null = null;
  private readonly configuredListeners = new Set<() => void>();

  set(ledger: ConversationServerA2aThreadLedgerRepository): void {
    if (this.ledger && this.ledger !== ledger) {
      throw new Error('The shared A2A thread ledger is already configured; reuse that instance across sign-ins.');
    }
    this.ledger = ledger;
    for (const listener of this.configuredListeners) listener();
  }

  onConfigured(listener: () => void): () => void {
    this.configuredListeners.add(listener);
    if (this.ledger) listener();
    return () => { this.configuredListeners.delete(listener); };
  }

  getIfConfigured(): ConversationServerA2aThreadLedgerRepository | undefined {
    return this.ledger ?? undefined;
  }

  get(): ConversationServerA2aThreadLedgerRepository {
    if (!this.ledger) throw new Error('The shared A2A thread ledger has not been configured by the main process.');
    return this.ledger;
  }
}

export const conversationServerA2aThreadLedgerProvider = new ConversationServerA2aThreadLedgerProvider();
