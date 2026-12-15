// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AuthorizedRecallIndex, type RecallIndexView } from './AuthorizedRecallIndex';
import { RecallCandidateRanker } from './RecallCandidateRanker';
import { RecallResultPacker, type RecallPackResult } from './RecallResultPacker';
import { type AuthorizedConversationRecord, type AuthorizedConversationSource, type AuthorizedMemorySource,
  type ConversationRevisionReference, type MemoryRevisionReference, type MultiDomainRecallOptions, type MultiDomainRecallResult,
  type PreparedRecallQuery, type RecallEmbedder, type RecallScopeKey, type RecallSourceReference } from './RecallTypes';
import { RecallText } from './RecallText';
import { RecallRequestDeadline } from './RecallRequestDeadline';

const MAX_QUERY_CHARACTERS = 512;
const MAX_QUERY_TERMS = 32;
const MAX_QUERY_VECTOR_DIMENSIONS = 4_096;
const MAX_CONVERSATION_SOURCE_RESULTS = 8;
const MAX_CONVERSATION_TEXT_CHARACTERS = 8_000;

/** Standalone retrieval core; no runtime registration is provided. Dependencies remain caller-owned. */
export class MultiDomainRecallEngine {
  private readonly index: AuthorizedRecallIndex;
  private readonly ranker = new RecallCandidateRanker();
  private readonly packer: RecallResultPacker;
  private readonly scope: RecallScopeKey;
  private readonly sourceEmbedDeadlineMs: number;

  constructor(
    private readonly memorySource: AuthorizedMemorySource,
    scope: RecallScopeKey,
    private readonly embedder: RecallEmbedder,
    private readonly conversationSource: AuthorizedConversationSource | null,
    options: MultiDomainRecallOptions = {},
  ) {
    this.scope = Object.freeze({ ...scope });
    this.sourceEmbedDeadlineMs = RecallRequestDeadline.boundedTimeoutMs(options.sourceEmbedDeadlineMs);
    this.index = new AuthorizedRecallIndex(memorySource, this.scope, embedder,
      this.sourceEmbedDeadlineMs, options.maxDenseUpsertsPerSync);
    this.packer = new RecallResultPacker(options);
  }

  async retrieve(queryInput: unknown, signal?: AbortSignal, renderedBudget?: number): Promise<MultiDomainRecallResult> {
    const text = RecallText.sanitize(queryInput, MAX_QUERY_CHARACTERS);
    const terms = RecallText.tokens(text, MAX_QUERY_TERMS);
    if (!text || terms.length === 0) return this.emptyResult('empty-query');

    const modelVersion = RecallText.sanitize(this.embedder.modelVersion, 128);
    if (!modelVersion || modelVersion !== this.embedder.modelVersion || signal?.aborted) {
      this.index.clear();
      return this.emptyResult('unavailable');
    }
    const view = await this.index.synchronize(modelVersion, signal);
    if (!view || this.embedder.modelVersion !== modelVersion || signal?.aborted) {
      if (this.embedder.modelVersion !== modelVersion || signal?.aborted) this.index.clear();
      return this.emptyResult('unavailable');
    }

    // A lexical-only view has nothing to compare against a query vector.
    const vector = view.records.some(entry => entry.vector !== null)
      ? await this.prepareQueryVector(text, modelVersion, signal)
      : null;
    if (this.embedder.modelVersion !== modelVersion || signal?.aborted) {
      this.index.clear();
      return this.emptyResult('unavailable');
    }
    const query: PreparedRecallQuery = { text, terms, vector, modelVersion };
    const conversations = await this.readConversations(query, signal);
    const ranked = this.ranker.rank(view, query);
    const packed = this.packer.pack(ranked, conversations, view.epoch, view.watermark, renderedBudget);

    if (!await this.revalidateMemory(view, packed, signal)) {
      this.index.clear();
      return this.emptyResult('unavailable');
    }
    if (!await this.revalidateConversations(packed, signal)) {
      this.index.clear();
      return this.emptyResult('unavailable');
    }
    if (this.embedder.modelVersion !== modelVersion || signal?.aborted) {
      this.index.clear();
      return this.emptyResult('unavailable');
    }
    return this.toResult(view, packed);
  }

  /** Explicit foreground-only warmup of at most 64 rows; retrieval never schedules a background embedding job. */
  async prewarmDense(maximumRecords = 16, signal?: AbortSignal): Promise<number> {
    const modelVersion = RecallText.sanitize(this.embedder.modelVersion, 128);
    if (!modelVersion || modelVersion !== this.embedder.modelVersion || signal?.aborted) {
      this.index.clear();
      return 0;
    }
    const view = await this.index.synchronize(modelVersion, signal);
    if (!view || signal?.aborted || this.embedder.modelVersion !== modelVersion) {
      if (signal?.aborted || this.embedder.modelVersion !== modelVersion) this.index.clear();
      return 0;
    }
    return this.index.prewarmDense(modelVersion, maximumRecords, signal);
  }

  private async prepareQueryVector(
    text: string,
    modelVersion: string,
    signal?: AbortSignal,
  ): Promise<readonly number[] | null> {
    const response = await this.requestDeadline().run(
      requestSignal => this.embedder.embed(text, requestSignal),
      signal,
    );
    if (response.status !== 'completed') return null;
    try {
      const embedded = response.value;
      if (!embedded || typeof embedded !== 'object') return null;
      const candidate = embedded as { readonly length?: unknown; readonly [index: number]: unknown };
      if (!Number.isSafeInteger(candidate.length) || (candidate.length as number) === 0 ||
        (candidate.length as number) > MAX_QUERY_VECTOR_DIMENSIONS || this.embedder.modelVersion !== modelVersion) return null;
      const vector: number[] = [];
      let magnitudeSquared = 0;
      for (let index = 0; index < (candidate.length as number); index++) {
        const value = candidate[index];
        if (typeof value !== 'number' || !Number.isFinite(value)) return null;
        vector.push(value);
        magnitudeSquared += value * value;
      }
      const magnitude = Math.sqrt(magnitudeSquared);
      if (!Number.isFinite(magnitude) || magnitude <= 0) return null;
      return vector.map(value => value / magnitude);
    } catch {
      return null;
    }
  }

  private async readConversations(query: PreparedRecallQuery, signal?: AbortSignal): Promise<readonly AuthorizedConversationRecord[]> {
    if (!this.conversationSource || signal?.aborted) return [];
    const response = await this.requestDeadline().run(
      requestSignal => this.conversationSource!.search(this.scope, query, MAX_CONVERSATION_SOURCE_RESULTS, requestSignal),
      signal,
    );
    if (response.status !== 'completed') return [];
    const records = response.value;
    if (!Array.isArray(records)) return [];
    const normalized: AuthorizedConversationRecord[] = [];
    for (const rawRecord of records.slice(0, MAX_CONVERSATION_SOURCE_RESULTS)) {
      const record = this.normalizeConversationRecord(rawRecord);
      if (record) normalized.push(record);
    }
    return normalized;
  }

  private normalizeConversationRecord(value: unknown): AuthorizedConversationRecord | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as {
      id?: unknown; conversationId?: unknown; revision?: unknown; quote?: unknown; source?: unknown;
    };
    const id = this.normalizeIdentifier(candidate.id, 128);
    const conversationId = this.normalizeIdentifier(candidate.conversationId, 128);
    const revision = typeof candidate.revision === 'string' && this.isOpaqueString(candidate.revision) ? candidate.revision : null;
    const quote = RecallText.sanitize(candidate.quote, MAX_CONVERSATION_TEXT_CHARACTERS);
    const source = this.normalizeSource(candidate.source);
    if (!id || !conversationId || !revision || !quote || !source) return null;
    return { id, conversationId, revision, quote, source };
  }

  private async revalidateMemory(view: RecallIndexView, packed: RecallPackResult, signal?: AbortSignal): Promise<boolean> {
    if (packed.memoryEvidence.length === 0) return true;
    const references: MemoryRevisionReference[] = packed.memoryEvidence.map(evidence => ({ id: evidence.id, revision: evidence.revision }));
    const response = await this.requestDeadline().run(
      requestSignal => this.memorySource.current(this.scope, { epoch: view.epoch, revisions: references }, requestSignal),
      signal,
    );
    return response.status === 'completed' && response.value.epoch === view.epoch &&
      this.hasExactReferences(references, response.value.revisions);
  }

  private async revalidateConversations(packed: RecallPackResult, signal?: AbortSignal): Promise<boolean> {
    if (packed.conversationEvidence.length === 0) return true;
    if (!this.conversationSource) return false;
    const references: ConversationRevisionReference[] = packed.conversationEvidence.map(evidence => ({
      id: evidence.id,
      conversationId: evidence.conversationId,
      revision: evidence.revision,
    }));
    const response = await this.requestDeadline().run(
      requestSignal => this.conversationSource!.current(this.scope, references, requestSignal),
      signal,
    );
    return response.status === 'completed' && this.hasExactConversationReferences(references, response.value);
  }

  private hasExactReferences(expected: readonly MemoryRevisionReference[], actual: unknown): boolean {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const pending = new Set(expected.map(reference => JSON.stringify([reference.id, reference.revision])!));
    for (const reference of actual) {
      if (!reference || typeof reference !== 'object' || typeof reference.id !== 'string' || typeof reference.revision !== 'string') return false;
      const key = JSON.stringify([reference.id, reference.revision])!;
      if (!pending.delete(key)) return false;
    }
    return pending.size === 0;
  }

  private hasExactConversationReferences(expected: readonly ConversationRevisionReference[], actual: unknown): boolean {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const pending = new Set(expected.map(reference => JSON.stringify([reference.conversationId, reference.id, reference.revision])!));
    for (const reference of actual) {
      if (!reference || typeof reference !== 'object' || typeof reference.id !== 'string' ||
        typeof reference.conversationId !== 'string' || typeof reference.revision !== 'string') return false;
      const key = JSON.stringify([reference.conversationId, reference.id, reference.revision])!;
      if (!pending.delete(key)) return false;
    }
    return pending.size === 0;
  }

  private normalizeSource(value: unknown): RecallSourceReference | null {
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { kind?: unknown; id?: unknown };
    const kind = this.normalizeIdentifier(candidate.kind, 64);
    const id = this.normalizeIdentifier(candidate.id, 128);
    return kind && id ? { kind, id } : null;
  }

  private normalizeIdentifier(value: unknown, maxCharacters: number): string | null {
    return typeof value === 'string' && value.length > 0 && value.length <= maxCharacters ? value : null;
  }

  private isOpaqueString(value: string): boolean {
    return value.length > 0 && value.length <= 256;
  }

  private requestDeadline(): RecallRequestDeadline {
    return new RecallRequestDeadline(this.sourceEmbedDeadlineMs);
  }

  private toResult(view: RecallIndexView, packed: RecallPackResult): MultiDomainRecallResult {
    return {
      status: 'ready',
      epoch: view.epoch,
      watermark: view.watermark,
      memoryEvidence: packed.memoryEvidence,
      conversationEvidence: packed.conversationEvidence,
      rendered: packed.rendered,
      renderedCharacters: packed.renderedCharacters,
      renderedBudget: packed.renderedBudget,
    };
  }

  private emptyResult(status: 'empty-query' | 'unavailable'): MultiDomainRecallResult {
    const packed = this.packer.pack(new Map(), [], '', '');
    return {
      status,
      memoryEvidence: [],
      conversationEvidence: [],
      rendered: packed.rendered,
      renderedCharacters: packed.renderedCharacters,
      renderedBudget: packed.renderedBudget,
    };
  }
}
