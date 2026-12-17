// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RankedRecallCandidate } from './RecallCandidateRanker';
import { MEMORY_DOMAINS, type AuthorizedConversationRecord, type ConversationEvidence, type MemoryDomain,
  type MemoryEvidence, type MultiDomainRecallOptions, type RecallSourceReference } from './RecallTypes';
import { RecallText } from './RecallText';
import { RecallFullTextLane } from './RecallFullTextLane';

const DEFAULT_RENDERED_BUDGET = 40_000;
const DEFAULT_CONVERSATION_SHARE = 0.2;
const DEFAULT_PRIORITY_SHARE = 0.25;
const DEFAULT_CONVERSATION_LIMIT = 4;
const MIN_FLOOR_TEXT_CHARACTERS = 40;
const FLOOR_TEXT_CHARACTERS = 160;
const EXTRA_MEMORY_TEXT_CHARACTERS = 320;
const CONVERSATION_QUOTE_CHARACTERS = 400;

export interface RecallPackResult {
  readonly memoryEvidence: readonly MemoryEvidence[];
  readonly conversationEvidence: readonly ConversationEvidence[];
  readonly rendered: string;
  readonly renderedCharacters: number;
  readonly renderedBudget: number;
}

/**
 * Selects per-domain floors first, then bounded priority lanes, full-text lanes (the top skills come back whole,
 * see RecallFullTextLane) and relevance lanes.
 */
export class RecallResultPacker {
  private readonly budget: number;
  private readonly conversationShare: number;
  private readonly priorityShare: number;
  private readonly conversationLimit: number;

  constructor(
    options: MultiDomainRecallOptions = {},
    private readonly fullTextLanes: readonly RecallFullTextLane[] = [RecallFullTextLane.SKILLS],
  ) {
    this.budget = RecallResultPacker.boundedInteger(options.renderedBudget, DEFAULT_RENDERED_BUDGET, 512, 100_000);
    this.conversationShare = RecallResultPacker.boundedShare(options.conversationBudgetShare, DEFAULT_CONVERSATION_SHARE);
    this.priorityShare = RecallResultPacker.boundedShare(options.priorityBudgetShare, DEFAULT_PRIORITY_SHARE);
    this.conversationLimit = RecallResultPacker.boundedInteger(options.maxConversationCandidates, DEFAULT_CONVERSATION_LIMIT, 0, 8);
  }

  pack(
    rankedByDomain: ReadonlyMap<MemoryDomain, readonly RankedRecallCandidate[]>,
    conversationRecords: readonly AuthorizedConversationRecord[],
    epoch: string,
    watermark: string,
    renderedBudget?: number,
  ): RecallPackResult {
    const budget = RecallResultPacker.boundedInteger(renderedBudget, this.budget, 512, 100_000);
    const memory: MemoryEvidence[] = [];
    const conversations: ConversationEvidence[] = [];
    const floorKeys = new Set<string>();
    const selectedMemoryKeys = new Set<string>();
    const selectedConversationKeys = new Set<string>();
    const boundedConversations = conversationRecords.slice(0, this.conversationLimit);
    const conversationCap = boundedConversations.length ? Math.floor(budget * this.conversationShare) : 0;
    const floorBudget = Math.max(0, budget - conversationCap);

    // Reserve a compact entry for each feasible quiet domain before spending
    // any of the shared floor budget on longer excerpts.
    const floors: RankedRecallCandidate[] = [];
    for (const domain of MEMORY_DOMAINS) {
      const candidate = rankedByDomain.get(domain)?.find(value => !value.priority);
      if (!candidate) continue;
      const evidence = this.memoryEvidence(candidate, MIN_FLOOR_TEXT_CHARACTERS);
      const proposed = [...memory, evidence];
      if (this.render(proposed, conversations, epoch, watermark).length > floorBudget) continue;
      const key = this.memoryKey(candidate);
      memory.push(evidence);
      floors.push(candidate);
      floorKeys.add(key);
      selectedMemoryKeys.add(key);
    }

    // Grow the reserved excerpts in deterministic rounds. Only copies used
    // for rendering are shortened; stored rows and revision identities stay intact.
    for (let limit = 2 * MIN_FLOOR_TEXT_CHARACTERS; limit <= FLOOR_TEXT_CHARACTERS; limit += MIN_FLOOR_TEXT_CHARACTERS) {
      for (const [index, candidate] of floors.entries()) {
        const expanded = this.memoryEvidence(candidate, limit);
        if (expanded.statement.length <= memory[index].statement.length) continue;
        const proposed = [...memory];
        proposed[index] = expanded;
        if (this.render(proposed, conversations, epoch, watermark).length <= floorBudget) memory[index] = expanded;
      }
    }

    let conversationCharacters = 0;
    for (const record of boundedConversations) {
      const key = this.conversationKey(record);
      if (selectedConversationKeys.has(key)) continue;
      const evidence = this.conversationEvidence(record);
      const previousLength = this.render(memory, conversations, epoch, watermark).length;
      const proposed = [...conversations, evidence];
      const nextLength = this.render(memory, proposed, epoch, watermark).length;
      const addedCharacters = nextLength - previousLength;
      if (addedCharacters <= 0 || conversationCharacters + addedCharacters > conversationCap || nextLength > budget) continue;
      conversations.push(evidence);
      selectedConversationKeys.add(key);
      conversationCharacters += addedCharacters;
    }

    const priorityCandidates = MEMORY_DOMAINS.flatMap(domain =>
      (rankedByDomain.get(domain) ?? []).filter(candidate => candidate.priority)
        .map(candidate => ({ domain, candidate })))
      .sort((left, right) => right.candidate.score - left.candidate.score ||
        MEMORY_DOMAINS.indexOf(left.domain) - MEMORY_DOMAINS.indexOf(right.domain) ||
        (left.candidate.entry.record.id < right.candidate.entry.record.id ? -1 :
          left.candidate.entry.record.id > right.candidate.entry.record.id ? 1 : 0));
    let priorityCharacters = 0;
    const priorityCap = Math.floor(budget * this.priorityShare);
    for (const { candidate } of priorityCandidates) {
      const key = this.memoryKey(candidate);
      if (selectedMemoryKeys.has(key) || floorKeys.has(key)) continue;
      const evidence = this.memoryEvidence(candidate, EXTRA_MEMORY_TEXT_CHARACTERS);
      const previousLength = this.render(memory, conversations, epoch, watermark).length;
      const proposed = [...memory, evidence];
      const nextLength = this.render(proposed, conversations, epoch, watermark).length;
      const addedCharacters = nextLength - previousLength;
      if (addedCharacters <= 0 || priorityCharacters + addedCharacters > priorityCap || nextLength > budget) continue;
      memory.push(evidence);
      selectedMemoryKeys.add(key);
      priorityCharacters += addedCharacters;
    }

    // Full-text lanes: a domain's best matches are recalled whole (skills: the top 4, as v7 sent them). A match
    // already selected as a short floor or priority excerpt is upgraded in place; otherwise it is added. Each stays
    // within the overall budget; a match that does not fit whole falls through to the relevance excerpt below.
    for (const lane of this.fullTextLanes) {
      for (const candidate of lane.select(rankedByDomain.get(lane.domain) ?? [])) {
        const key = this.memoryKey(candidate);
        const evidence = this.memoryEvidence(candidate, lane.textCharacters);
        const index = memory.findIndex(value => this.evidenceKey(value) === key);
        if (index >= 0 && evidence.statement.length <= memory[index].statement.length) continue;
        const proposed = [...memory];
        if (index >= 0) proposed[index] = evidence;
        else proposed.push(evidence);
        if (this.render(proposed, conversations, epoch, watermark).length > budget) continue;
        memory.splice(0, memory.length, ...proposed);
        selectedMemoryKeys.add(key);
      }
    }

    const cursors = new Map<MemoryDomain, number>(MEMORY_DOMAINS.map(domain => [domain, 0] as const));
    let madeProgress = true;
    while (madeProgress) {
      madeProgress = false;
      for (const domain of MEMORY_DOMAINS) {
        const candidates = rankedByDomain.get(domain) ?? [];
        let cursor = cursors.get(domain) ?? 0;
        while (cursor < candidates.length) {
          const candidate = candidates[cursor++];
          const key = this.memoryKey(candidate);
          if (candidate.priority || selectedMemoryKeys.has(key)) continue;
          const evidence = this.memoryEvidence(candidate, EXTRA_MEMORY_TEXT_CHARACTERS);
          const proposed = [...memory, evidence];
          if (this.render(proposed, conversations, epoch, watermark).length <= budget) {
            memory.push(evidence);
            selectedMemoryKeys.add(key);
            madeProgress = true;
            break;
          }
        }
        cursors.set(domain, cursor);
      }
    }

    const rendered = this.render(memory, conversations, epoch, watermark);
    return {
      memoryEvidence: memory,
      conversationEvidence: conversations,
      rendered,
      renderedCharacters: rendered.length,
      renderedBudget: budget,
    };
  }

  private memoryEvidence(candidate: RankedRecallCandidate, textLimit: number): MemoryEvidence {
    return {
      id: candidate.entry.record.id,
      domain: candidate.entry.record.domain,
      revision: candidate.entry.record.revision,
      score: candidate.score,
      priority: candidate.priority,
      occurredAt: candidate.entry.record.occurredAt,
      statement: RecallText.truncate(candidate.entry.record.statement, textLimit),
      source: this.displaySource(candidate.entry.record.source),
    };
  }

  private conversationEvidence(record: AuthorizedConversationRecord): ConversationEvidence {
    return {
      id: record.id,
      conversationId: record.conversationId,
      revision: record.revision,
      quote: RecallText.truncate(record.quote, CONVERSATION_QUOTE_CHARACTERS),
      source: this.displaySource(record.source),
    };
  }

  private displaySource(value: RecallSourceReference): RecallSourceReference {
    return { kind: value.kind, id: value.id };
  }

  private render(
    memory: readonly MemoryEvidence[],
    conversations: readonly ConversationEvidence[],
    epoch: string,
    watermark: string,
  ): string {
    if (memory.length === 0 && conversations.length === 0) return '';
    const blocks: string[] = [];
    if (memory.length) blocks.push(`<memory_evidence>${ memory.map(value => this.renderMemory(value)).join('') }</memory_evidence>`);
    if (conversations.length) {
      blocks.push(`<conversation_evidence>${ conversations.map(value => this.renderConversation(value)).join('') }</conversation_evidence>`);
    }
    return `<multi_domain_recall epoch="${ RecallText.escapeXml(epoch) }" watermark="${ RecallText.escapeXml(watermark) }">${ blocks.join('') }</multi_domain_recall>`;
  }

  private renderMemory(value: MemoryEvidence): string {
    return `<memory domain="${ value.domain }" id="${ RecallText.escapeXml(value.id) }" revision="${ RecallText.escapeXml(value.revision) }" occurred_at="${ RecallText.escapeXml(value.occurredAt) }" score="${ value.score.toFixed(4) }" priority="${ value.priority }"><source kind="${ RecallText.escapeXml(value.source.kind) }" id="${ RecallText.escapeXml(value.source.id) }"/><statement>${ RecallText.escapeXml(value.statement) }</statement></memory>`;
  }

  private renderConversation(value: ConversationEvidence): string {
    return `<conversation id="${ RecallText.escapeXml(value.id) }" conversation_id="${ RecallText.escapeXml(value.conversationId) }" revision="${ RecallText.escapeXml(value.revision) }"><source kind="${ RecallText.escapeXml(value.source.kind) }" id="${ RecallText.escapeXml(value.source.id) }"/><quote>&quot;${ RecallText.escapeXml(value.quote) }&quot;</quote></conversation>`;
  }

  private memoryKey(candidate: RankedRecallCandidate): string {
    return JSON.stringify([candidate.entry.record.domain, candidate.entry.record.id, candidate.entry.record.revision])!;
  }

  private evidenceKey(value: MemoryEvidence): string {
    return JSON.stringify([value.domain, value.id, value.revision])!;
  }

  private conversationKey(record: AuthorizedConversationRecord): string {
    return JSON.stringify([record.conversationId, record.id, record.revision])!;
  }

  private static boundedInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(minimum, Math.min(maximum, Math.floor(value)))
      : fallback;
  }

  private static boundedShare(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(0.5, value)) : fallback;
  }
}
