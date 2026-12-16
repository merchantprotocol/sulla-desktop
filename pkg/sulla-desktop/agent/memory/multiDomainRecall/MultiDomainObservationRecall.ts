// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MultiDomainRecallEngine } from './MultiDomainRecallEngine';
import type { MultiDomainObservationRecallSource } from './MultiDomainObservationRecallSource';
import type { MemoryDomain, MultiDomainRecallResult } from './RecallTypes';

export interface MultiDomainObservationRecallResult extends MultiDomainRecallResult {
  /** Domains with more active observations than the 256-row window; their oldest rows were not searched. */
  readonly windowedDomains: readonly MemoryDomain[];
}

/** One recall request shares its sync read; final current-revision revalidation reads storage again. */
export class MultiDomainObservationRecall {
  constructor(
    private readonly engine: MultiDomainRecallEngine,
    private readonly source: MultiDomainObservationRecallSource,
  ) {}

  async retrieve(query: unknown, signal?: AbortSignal, renderedBudget?: number): Promise<MultiDomainObservationRecallResult> {
    return this.source.withRequestSnapshot(async () => {
      const result = await this.engine.retrieve(query, signal, renderedBudget);
      return { ...result, windowedDomains: this.source.windowedDomains };
    });
  }

  async prewarmDense(maximumRecords = 16, signal?: AbortSignal): Promise<number> {
    return this.source.withRequestSnapshot(() => this.engine.prewarmDense(maximumRecords, signal));
  }
}
