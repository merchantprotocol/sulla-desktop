// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MultiDomainMemoryService } from '../MultiDomainMemoryService';
import type { MultiDomainObservationRecord } from '../MultiDomainObservationContracts';
import type { GoalsMaterialMessage, GoalsMaterialRepository } from './GoalsMaterialRepository';

export interface GoalsSeedRecordMeta {
  readonly meta?: { readonly seededAt?: string | null } | null;
}

export interface GoalsSeedMemoryItem {
  readonly domain: 'human' | 'projects';
  readonly content: string;
  readonly evidenceKind: 'inferred';
  readonly createdAt: string;
  readonly sourceConversationId: string;
  readonly fromSeq: string;
  readonly toSeq: string;
}

export interface GoalsSeedPlan {
  readonly memoryItems: readonly GoalsSeedMemoryItem[];
  /** Newest-first batches; all content remains unmodified source material. */
  readonly conversationBatches: readonly (readonly GoalsMaterialMessage[])[];
}

export interface GoalsSeedMemoryReader {
  list(input: {
    readonly domains: readonly ('human' | 'projects')[];
    readonly limit: number;
    readonly offset: number;
    readonly includeArchived: boolean;
  }): Promise<readonly MultiDomainObservationRecord[]>;
}

export interface GoalsSeedPlannerOptions {
  readonly maxRecencyMs: number;
  readonly maxMemoryItemsPerDomain: number;
  readonly maxConversationMessages: number;
  readonly batchSize: number;
}

const DEFAULT_OPTIONS: Readonly<GoalsSeedPlannerOptions> = Object.freeze({
  maxRecencyMs: 180 * 24 * 60 * 60_000,
  maxMemoryItemsPerDomain: 100,
  maxConversationMessages: 400,
  batchSize: 100,
});

/** Read-only one-time seed planning; the caller owns applying the plan and setting meta.seededAt. */
export class GoalsSeedPlanner {
  private readonly options: GoalsSeedPlannerOptions;

  constructor(
    private readonly material: GoalsMaterialRepository,
    private readonly memory: GoalsSeedMemoryReader = new MultiDomainMemoryService(),
    options: Partial<GoalsSeedPlannerOptions> = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  async plan(record: GoalsSeedRecordMeta): Promise<GoalsSeedPlan | null> {
    if (typeof record.meta?.seededAt === 'string' && record.meta.seededAt.trim()) return null;

    const memoryItems: GoalsSeedMemoryItem[] = [];
    for (const domain of ['human', 'projects'] as const) {
      const records = await this.memory.list({
        domains: [domain],
        limit: Math.max(1, Math.floor(this.options.maxMemoryItemsPerDomain)),
        offset: 0,
        includeArchived: false,
      });
      for (const item of records) memoryItems.push(this.toMemoryItem(domain, item));
    }

    const recent = await this.material.recentHumanMessages(this.options.maxRecencyMs, this.options.maxConversationMessages);
    return { memoryItems, conversationBatches: this.batches(recent) };
  }

  private toMemoryItem(domain: 'human' | 'projects', record: MultiDomainObservationRecord): GoalsSeedMemoryItem {
    return {
      domain,
      content: record.content,
      evidenceKind: 'inferred',
      createdAt: record.createdAt,
      sourceConversationId: record.provenance.sourceConversationId,
      fromSeq: record.provenance.fromSeq,
      toSeq: record.provenance.toSeq,
    };
  }

  private batches(messages: readonly GoalsMaterialMessage[]): GoalsMaterialMessage[][] {
    const maxBatchSize = Math.max(1, Math.min(GoalsMaterialRepository.MAX_BATCH_SIZE, Math.floor(this.options.batchSize)));
    const batches: GoalsMaterialMessage[][] = [];
    for (let index = 0; index < messages.length; index += maxBatchSize) {
      batches.push(messages.slice(index, index + maxBatchSize));
    }
    return batches;
  }
}
