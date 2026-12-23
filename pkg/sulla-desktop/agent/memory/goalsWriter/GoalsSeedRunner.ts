// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { GoalsPolicy } from '../../goals/GoalsPolicy';
import { GoalsRecordUnavailableError } from '../../goals/GoalsRecordRepository';
import type { GoalsExtractionApplyContext } from './GoalsExtractionApplier';
import type { GoalsExtractionEvidenceMessage } from './GoalsExtraction';
import { GoalsSeedPlanner, type GoalsSeedPlan } from './GoalsSeedPlanner';
import { GoalsWriter } from './GoalsWriter';

export interface GoalsSeedRunnerLogger {
  info(...args: unknown[]): void;
}

/** Applies the read-only legacy-memory/history seed through the normal writer and policy path once. */
export class GoalsSeedRunner {
  static readonly MAX_SOURCE_TEXT_CHARS = 4_000;

  constructor(
    private readonly policy: GoalsPolicy,
    private readonly planner: GoalsSeedPlanner,
    private readonly writer: GoalsWriter,
    private readonly logger: GoalsSeedRunnerLogger = console,
  ) {}

  async seedIfNeeded(): Promise<boolean> {
    const writerThreadId = 'goals-writer:seed';
    const policyContext = { writerThreadId, conversationId: 'goals-seed' };
    const loaded = await this.policy.read(policyContext);
    if (loaded.status === 'unavailable') throw new GoalsRecordUnavailableError(`Goals record unavailable: ${ loaded.reason }`);
    if (loaded.record.meta.seededAt !== null) return false;

    const plan = await this.planner.plan(loaded.record);
    if (!plan) return false;
    let batchCount = 0;
    let sourceMessageCount = 0;
    for (const group of this.sourceGroups(plan)) {
      for (let offset = 0; offset < group.messages.length; offset += GoalsWriter.MAX_MESSAGES_PER_BATCH) {
        const messages = group.messages.slice(offset, offset + GoalsWriter.MAX_MESSAGES_PER_BATCH);
        if (messages.length === 0) continue;
        const context = this.batchContext(writerThreadId, group.conversationId, messages);
        await this.writer.reviewSeedBatch(messages, context);
        batchCount++;
        sourceMessageCount += messages.length;
      }
    }

    await this.policy.markSeeded(policyContext);
    this.logger.info(`[GoalsWriter] ${ JSON.stringify({ event: 'seed_completed', batchCount, sourceMessageCount }) }`);
    return true;
  }

  private sourceGroups(plan: GoalsSeedPlan): Array<{ conversationId: string; messages: GoalsExtractionEvidenceMessage[] }> {
    const grouped = new Map<string, Map<string, GoalsExtractionEvidenceMessage>>();
    for (const item of plan.memoryItems) {
      this.addMessage(grouped, {
        conversationId: item.sourceConversationId,
        seq: item.toSeq,
        createdAt: item.createdAt,
        text: item.content,
        evidenceKind: item.evidenceKind,
      });
    }
    for (const batch of plan.conversationBatches) {
      for (const message of batch) this.addMessage(grouped, message);
    }

    return [...grouped.entries()].map(([conversationId, messages]) => ({
      conversationId,
      messages: [...messages.values()].sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0),
    }));
  }

  private addMessage(
    grouped: Map<string, Map<string, GoalsExtractionEvidenceMessage>>,
    message: GoalsExtractionEvidenceMessage,
  ): void {
    if (!message.conversationId.trim() || !/^\d+$/.test(String(message.seq)) || !message.text.trim()) return;
    const createdAt = message.createdAt instanceof Date ? message.createdAt.toISOString() : message.createdAt;
    if (!Number.isFinite(new Date(createdAt).getTime())) return;
    const conversation = grouped.get(message.conversationId) ?? new Map<string, GoalsExtractionEvidenceMessage>();
    const seq = String(message.seq);
    const existing = conversation.get(seq);
    if (existing && existing.evidenceKind !== 'inferred' && message.evidenceKind === 'inferred') return;
    const text = existing?.evidenceKind === 'inferred' && message.evidenceKind === 'inferred'
      ? `${ existing.text }\n\n${ message.text }`.slice(0, GoalsSeedRunner.MAX_SOURCE_TEXT_CHARS)
      : message.text.slice(0, GoalsSeedRunner.MAX_SOURCE_TEXT_CHARS);
    conversation.set(seq, {
      conversationId: message.conversationId,
      seq,
      createdAt,
      text,
      ...(message.evidenceKind ? { evidenceKind: message.evidenceKind } : {}),
    });
    grouped.set(message.conversationId, conversation);
  }

  private batchContext(
    writerThreadId: string,
    conversationId: string,
    messages: readonly GoalsExtractionEvidenceMessage[],
  ): GoalsExtractionApplyContext {
    const sequences = messages.map(message => BigInt(message.seq)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    return {
      writerThreadId,
      conversationId,
      fromSeq: sequences[0].toString(),
      toSeq: sequences[sequences.length - 1].toString(),
    };
  }
}
