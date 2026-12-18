// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MultiDomainObservationRecallFactory } from '../../memory/multiDomainRecall/MultiDomainObservationRecallFactory';
import type { MultiDomainObservationRecallResult } from '../../memory/multiDomainRecall/MultiDomainObservationRecall';
import type { RecallEmbedder } from '../../memory/multiDomainRecall/RecallTypes';

/** The first integrated reader is lexical-only; it performs no provider or network call. */
export class LexicalOnlyMemoryRecallEmbedder implements RecallEmbedder {
  readonly modelVersion = 'desktop-memory-lexical-v1';

  embed(): readonly number[] {
    return [];
  }
}

/** Trusted installation-wide scope; the approved storage contract is global today. */
const DESKTOP_MEMORY_RECALL_SCOPE = Object.freeze({
  subjectId: 'desktop-installation',
  agentId:   'desktop-runtime',
  authEpoch: 'desktop-global-v1',
});

/** Builds and retains the incremental, read-only eight-domain recall index for this Desktop process. */
export class MultiDomainObservationRecallProvider {
  private readonly recall;

  constructor(
    factory = new MultiDomainObservationRecallFactory(),
    embedder: RecallEmbedder = new LexicalOnlyMemoryRecallEmbedder(),
  ) {
    this.recall = factory.create({
      scope: DESKTOP_MEMORY_RECALL_SCOPE,
      embedder,
      options: {
        // Fallback default; callers pass the per-request renderedBudget dynamically.
        renderedBudget: 40_000,
        // No dense adapter is configured yet; keep reads deterministic and local.
        maxDenseUpsertsPerSync: 0,
      },
    });
  }

  retrieve(query: string, renderedBudget: number, signal?: AbortSignal): Promise<MultiDomainObservationRecallResult> {
    return this.recall.retrieve(query, signal, renderedBudget);
  }
}

/** Lazy database access occurs only when an observations-enabled user turn requests recall. */
export const multiDomainObservationRecallProvider = new MultiDomainObservationRecallProvider();
