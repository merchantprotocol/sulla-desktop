// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IndexedMemoryEntry, RecallIndexView } from './AuthorizedRecallIndex';
import { MEMORY_DOMAINS, RecallCapacity, type MemoryDomain, type PreparedRecallQuery } from './RecallTypes';

/** Lexical-only scans cover everything the index may hold for a domain, seeded rows included. */
const MAX_COLD_SCAN_PER_DOMAIN = RecallCapacity.ROWS_PER_DOMAIN;
const MAX_QUALIFYING_PER_DOMAIN = 16;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

export interface RankedRecallCandidate {
  readonly entry: IndexedMemoryEntry;
  readonly score: number;
  readonly priority: boolean;
}

/** Deterministic per-domain hybrid ranker; the query is prepared exactly once by its caller. */
export class RecallCandidateRanker {
  rank(view: RecallIndexView, query: PreparedRecallQuery): ReadonlyMap<MemoryDomain, readonly RankedRecallCandidate[]> {
    const ranked = new Map<MemoryDomain, readonly RankedRecallCandidate[]>();
    const queryTerms = [...new Set(query.terms)];
    for (const domain of MEMORY_DOMAINS) {
      const allRows = view.records.filter(entry => entry.record.domain === domain);
      const scannedRows = query.vector ? allRows : allRows.slice(0, MAX_COLD_SCAN_PER_DOMAIN);
      ranked.set(domain, this.rankDomain(scannedRows, queryTerms, query.vector));
    }
    return ranked;
  }

  private rankDomain(
    rows: readonly IndexedMemoryEntry[],
    queryTerms: readonly string[],
    queryVector: readonly number[] | null,
  ): readonly RankedRecallCandidate[] {
    if (rows.length === 0 || queryTerms.length === 0) return [];
    const documentFrequencies = new Map<string, number>();
    let totalDocumentLength = 0;
    for (const row of rows) {
      let length = 0;
      for (const [term, frequency] of row.terms) {
        documentFrequencies.set(term, (documentFrequencies.get(term) ?? 0) + 1);
        length += frequency;
      }
      totalDocumentLength += length;
    }
    const averageLength = Math.max(1, totalDocumentLength / rows.length);
    const lexical = new Map<IndexedMemoryEntry, number>();
    let maximumLexical = 0;
    for (const row of rows) {
      const score = this.bm25(row, queryTerms, documentFrequencies, rows.length, averageLength);
      lexical.set(row, score);
      maximumLexical = Math.max(maximumLexical, score);
    }

    const candidates: RankedRecallCandidate[] = [];
    for (const row of rows) {
      const lexicalScore = maximumLexical > 0 ? (lexical.get(row) ?? 0) / maximumLexical : 0;
      const denseScore = queryVector && row.vector ? this.cosine(row.vector, queryVector) : 0;
      const score = queryVector && row.vector
        ? (0.65 * denseScore) + (0.35 * lexicalScore)
        : lexicalScore;
      if (!Number.isFinite(score) || score < 0.03 || (lexicalScore === 0 && denseScore < 0.15)) continue;
      candidates.push({
        entry: row,
        score: Math.max(0, Math.min(1, score)),
      priority: row.record.priority,
      });
    }
    const compare = (left: RankedRecallCandidate, right: RankedRecallCandidate): number =>
      right.score - left.score ||
      (left.entry.record.occurredAt < right.entry.record.occurredAt ? 1 : left.entry.record.occurredAt > right.entry.record.occurredAt ? -1 : 0) ||
      (left.entry.record.id < right.entry.record.id ? -1 : left.entry.record.id > right.entry.record.id ? 1 : 0);
    candidates.sort(compare);
    const bounded = candidates.slice(0, MAX_QUALIFYING_PER_DOMAIN);
    const quiet = candidates.find(candidate => !candidate.priority);
    if (quiet && !bounded.includes(quiet)) {
      bounded.pop();
      bounded.push(quiet);
      bounded.sort(compare);
    }
    return bounded;
  }

  private bm25(
    row: IndexedMemoryEntry,
    queryTerms: readonly string[],
    documentFrequencies: ReadonlyMap<string, number>,
    documentCount: number,
    averageLength: number,
  ): number {
    let documentLength = 0;
    for (const frequency of row.terms.values()) documentLength += frequency;
    let score = 0;
    for (const term of queryTerms) {
      const frequency = row.terms.get(term) ?? 0;
      if (frequency === 0) continue;
      const documentFrequency = documentFrequencies.get(term) ?? 0;
      const idf = Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
      const denominator = frequency + BM25_K1 * (1 - BM25_B + BM25_B * documentLength / averageLength);
      score += idf * (frequency * (BM25_K1 + 1)) / denominator;
    }
    return score;
  }

  private cosine(left: readonly number[], right: readonly number[]): number {
    if (left.length === 0 || left.length !== right.length) return 0;
    let dot = 0;
    for (let index = 0; index < left.length; index++) dot += left[index] * right[index];
    return Number.isFinite(dot) ? Math.max(0, Math.min(1, dot)) : 0;
  }
}
