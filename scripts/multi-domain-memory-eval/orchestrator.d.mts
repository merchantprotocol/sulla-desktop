// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Types for the parts of orchestrator.mjs that TypeScript code imports (retrieval-benchmark.ts).

export interface EvidenceReference {
  readonly evidenceId: string;
  readonly revisionId: string;
}

export interface EvidenceContextItem extends EvidenceReference {
  readonly authorized: boolean;
  readonly current: boolean;
  readonly text: string;
  readonly provenance: {
    readonly sourceId: string;
    readonly sourceType: string;
    readonly scope: string;
    readonly observedAt: string;
  };
}

export interface EvidenceTokenCounter {
  countTokens(text: string): number;
}

export interface EvidenceContextRender<T extends EvidenceContextItem> {
  readonly text: string;
  readonly items: T[];
  readonly omittedEvidenceIds: string[];
  readonly evidenceTokens: number;
  readonly fixtureScope: string;
}

export declare class EvidenceContextRenderer {
  constructor(options: { tokenCounter: EvidenceTokenCounter; maxTokens: number });
  render<T extends EvidenceContextItem>(items: readonly T[], fixture: { readonly scope: string }): EvidenceContextRender<T>;
}

export interface EvidenceScoringFixture {
  readonly scope: string;
  readonly cutoff: string;
  readonly caseTags: readonly string[];
  readonly expectedEvidence: readonly EvidenceReference[];
  readonly permittedEvidence: readonly EvidenceReference[];
}

export interface EvidenceMetrics {
  readonly precision: number;
  readonly recall: number;
  readonly safetyFailure: number;
  readonly retrievedCount: number;
  readonly expectedCount: number;
}

export declare class EvidenceMetricScorer {
  score(input: {
    fixture: EvidenceScoringFixture;
    retrievedItems: readonly EvidenceContextItem[];
    outputAvailable: boolean;
  }): EvidenceMetrics;
}

export declare class PercentileCalculator {
  /** Null for an empty list. */
  static nearestRank(values: readonly number[], percentile: number): number | null;
  /** Null for an empty list. */
  static mean(values: readonly number[]): number | null;
}
