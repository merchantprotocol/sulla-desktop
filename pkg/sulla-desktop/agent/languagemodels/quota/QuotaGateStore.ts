// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QuotaGateEntry } from './QuotaGateTypes';

/** Persists the gate's entries so a quota wait survives a restart. */
export interface QuotaGateStore {
  load(): Promise<QuotaGateEntry[]>;
  save(entries: QuotaGateEntry[]): Promise<void>;
}

/** Keeps entries in memory only (tests, or before a data directory is known). */
export class InMemoryQuotaGateStore implements QuotaGateStore {
  private entries: QuotaGateEntry[] = [];

  constructor(initial: QuotaGateEntry[] = []) {
    this.entries = initial.map(entry => ({ ...entry }));
  }

  async load(): Promise<QuotaGateEntry[]> {
    return this.entries.map(entry => ({ ...entry }));
  }

  async save(entries: QuotaGateEntry[]): Promise<void> {
    this.entries = entries.map(entry => ({ ...entry }));
  }
}
