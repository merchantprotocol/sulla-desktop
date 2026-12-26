// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'crypto';
import type {
  AgentThreadTokenUsageSummary,
  AgentTokenUsageProvider,
  AgentTokenUsageSample,
} from '@pkg/shared/agentThreadTokenUsage';
import { PricingCatalog } from './PricingCatalog';
import { UsageWriteQueue, type UsageWriteQueueDrainEnqueue } from './UsageWriteQueue';

export interface AgentThreadTokenUsageState {
  version: 1;
  threadId: string;
  providers: AgentTokenUsageProvider[];
  turns: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  estimatedCostUsd: number;
  newSessions: number;
  resumedSessions: number;
}

export interface AgentThreadTokenUsageRepository {
  read(threadId: string): Promise<unknown>;
  write(threadId: string, state: AgentThreadTokenUsageState): Promise<void>;
}

export interface AgentThreadTokenUsageSettingsStore {
  setting(key: string, fallback: unknown): Promise<unknown>;
  saveSetting(key: string, value: string): Promise<void>;
}

interface PendingAgentThreadUsageBatch {
  samples: AgentTokenUsageSample[];
  timer?: ReturnType<typeof setTimeout>;
}

/** Stores one compact aggregate per graph thread under an indexed settings key. */
export class SettingsAgentThreadTokenUsageRepository implements AgentThreadTokenUsageRepository {
  private static readonly keyPrefix = 'agent-thread-token-usage-v1:';

  constructor(private readonly settings: AgentThreadTokenUsageSettingsStore) {}

  read(threadId: string): Promise<unknown> {
    return this.settings.setting(this.key(threadId), null);
  }

  write(threadId: string, state: AgentThreadTokenUsageState): Promise<void> {
    return this.settings.saveSetting(this.key(threadId), JSON.stringify(state));
  }

  private key(threadId: string): string {
    const digest = crypto.createHash('sha256').update(threadId).digest('hex');
    return `${SettingsAgentThreadTokenUsageRepository.keyPrefix}${digest}`;
  }
}

/**
 * Records provider counts without retaining content and reads exactly one thread key.
 * Per-thread DISPLAY totals only (the worker chart). It is not a ledger: fleet, agent
 * and provider numbers come from `provider_usage_records`; don't build on this.
 */
export class AgentThreadTokenUsageService {
  private static readonly threadIdPattern = /^[A-Za-z0-9_.:-]{1,160}$/;
  private static readonly modelPattern = /^[A-Za-z0-9._/-]{1,120}$/;
  private static readonly queueKeyPrefix = 'agent-thread-token-usage:';
  private static readonly flushDelayMs = 2_000;
  /**
   * Provider usage samples are count-only and process-local until their batch is saved.
   * Each thread flushes once per fixed window after its first buffered sample; summary reads
   * and queue shutdown force an immediate flush. A hard process crash can lose at most the
   * samples buffered in the current window; normal queue shutdown does not discard them.
   */
  private readonly pendingByThread = new Map<string, PendingAgentThreadUsageBatch>();

  constructor(
    private readonly repository: AgentThreadTokenUsageRepository,
    private readonly queue: UsageWriteQueue,
    private readonly pricing: PricingCatalog,
  ) {
    this.queue.registerDrainHandler((key, enqueue) => this.flushPending(key, enqueue));
  }

  record(sample: AgentTokenUsageSample): Promise<void> {
    const safe = this.normalizeSample(sample);
    if (!safe) return Promise.resolve();
    if (!this.queue.isAccepting) return Promise.reject(new Error('UsageWriteQueue is not running'));
    let batch = this.pendingByThread.get(safe.threadId);
    if (!batch) {
      batch = { samples: [] };
      this.pendingByThread.set(safe.threadId, batch);
    }
    batch.samples.push(safe);
    this.scheduleFlush(safe.threadId);
    return Promise.resolve();
  }

  async summary(threadId: string): Promise<AgentThreadTokenUsageSummary> {
    const safeThreadId = this.safeThreadId(threadId);
    if (!safeThreadId) throw new Error('Invalid thread id');
    await this.queue.drain(this.queueKey(safeThreadId));
    return this.toSummary(safeThreadId, this.state(await this.repository.read(safeThreadId), safeThreadId));
  }

  private normalizeSample(sample: AgentTokenUsageSample): AgentTokenUsageSample | null {
    if (!sample || (sample.provider !== 'claude-code' && sample.provider !== 'codex' && sample.provider !== 'antigravity')) return null;
    const threadId = this.safeThreadId(sample.threadId);
    if (!threadId) return null;
    const sessionMode = sample.sessionMode;
    if (sessionMode !== 'new' && sessionMode !== 'resume' && sessionMode !== 'reseed') return null;
    const value = (candidate: unknown): number | null =>
      typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : null;
    const counts = {
      inputTokens: value(sample.inputTokens),
      cachedInputTokens: value(sample.cachedInputTokens),
      cacheWriteInputTokens: value(sample.cacheWriteInputTokens),
      outputTokens: value(sample.outputTokens),
      reasoningTokens: value(sample.reasoningTokens),
    };
    if (Object.values(counts).every(count => count === null)) return null;
    return {
      provider: sample.provider,
      threadId,
      model: typeof sample.model === 'string' && AgentThreadTokenUsageService.modelPattern.test(sample.model) ? sample.model : 'unknown',
      sessionMode,
      ...counts,
    };
  }

  private safeThreadId(value: unknown): string | null {
    return typeof value === 'string' && AgentThreadTokenUsageService.threadIdPattern.test(value) ? value : null;
  }

  private state(value: unknown, threadId: string): AgentThreadTokenUsageState {
    let stored = value;
    if (typeof stored === 'string') {
      try { stored = JSON.parse(stored) as unknown } catch { return this.empty(threadId) }
    }
    if (!stored || typeof stored !== 'object') return this.empty(threadId);
    const candidate = stored as Partial<AgentThreadTokenUsageState>;
    if (candidate.version !== 1 || candidate.threadId !== threadId) return this.empty(threadId);
    const providers = Array.isArray(candidate.providers)
      ? [...new Set(candidate.providers.filter((provider): provider is AgentTokenUsageProvider => provider === 'claude-code' || provider === 'codex' || provider === 'antigravity'))]
      : [];
    const number = (input: unknown): number =>
      typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : 0;
    return {
      version: 1,
      threadId,
      providers,
      turns: number(candidate.turns),
      freshInputTokens: number(candidate.freshInputTokens),
      cacheReadTokens: number(candidate.cacheReadTokens),
      cacheWriteTokens: number(candidate.cacheWriteTokens),
      outputTokens: number(candidate.outputTokens),
      reasoningTokens: number(candidate.reasoningTokens),
      estimatedCostUsd: typeof candidate.estimatedCostUsd === 'number' && Number.isFinite(candidate.estimatedCostUsd) && candidate.estimatedCostUsd >= 0
        ? candidate.estimatedCostUsd : 0,
      newSessions: number(candidate.newSessions),
      resumedSessions: number(candidate.resumedSessions),
    };
  }

  private empty(threadId: string): AgentThreadTokenUsageState {
    return {
      version: 1,
      threadId,
      providers: [],
      turns: 0,
      freshInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      estimatedCostUsd: 0,
      newSessions: 0,
      resumedSessions: 0,
    };
  }

  private add(current: AgentThreadTokenUsageState, sample: AgentTokenUsageSample): AgentThreadTokenUsageState {
    const input = sample.inputTokens ?? 0;
    const reportedCached = sample.cachedInputTokens ?? 0;
    const cacheRead = sample.provider === 'codex' ? Math.min(input, reportedCached) : reportedCached;
    const freshInput = sample.provider === 'codex' ? Math.max(0, input - cacheRead) : input;
    const cacheWrite = sample.provider === 'claude-code' || sample.provider === 'antigravity' ? sample.cacheWriteInputTokens ?? 0 : 0;
    const output = sample.outputTokens ?? 0;
    const reasoning = sample.reasoningTokens ?? 0;
    const estimate = this.pricing.estimateBillableTokens(sample.model, {
      freshInputTokens: freshInput,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
    });
    const addCount = (left: number, right: number): number => Math.min(Number.MAX_SAFE_INTEGER, left + right);
    return {
      version: 1,
      threadId: current.threadId,
      providers: current.providers.includes(sample.provider) ? current.providers : [...current.providers, sample.provider],
      turns: addCount(current.turns, 1),
      freshInputTokens: addCount(current.freshInputTokens, freshInput),
      cacheReadTokens: addCount(current.cacheReadTokens, cacheRead),
      cacheWriteTokens: addCount(current.cacheWriteTokens, cacheWrite),
      outputTokens: addCount(current.outputTokens, output),
      reasoningTokens: addCount(current.reasoningTokens, reasoning),
      estimatedCostUsd: current.estimatedCostUsd + estimate.cost,
      newSessions: addCount(current.newSessions, sample.sessionMode === 'new' || sample.sessionMode === 'reseed' ? 1 : 0),
      resumedSessions: addCount(current.resumedSessions, sample.sessionMode === 'resume' ? 1 : 0),
    };
  }

  private toSummary(threadId: string, state: AgentThreadTokenUsageState): AgentThreadTokenUsageSummary {
    const inputTokens = state.freshInputTokens + state.cacheReadTokens + state.cacheWriteTokens;
    return {
      threadId,
      provider: state.providers.length > 1 ? 'mixed' : state.providers[0] ?? null,
      turns: state.turns,
      inputTokens,
      freshInputTokens: state.freshInputTokens,
      cacheReadTokens: state.cacheReadTokens,
      cacheWriteTokens: state.cacheWriteTokens,
      outputTokens: state.outputTokens,
      reasoningTokens: state.reasoningTokens,
      estimatedCostUsd: state.estimatedCostUsd,
      cacheHitRate: inputTokens > 0 ? state.cacheReadTokens / inputTokens : 0,
      newSessions: state.newSessions,
      resumedSessions: state.resumedSessions,
    };
  }

  private queueKey(threadId: string): string {
    return `${AgentThreadTokenUsageService.queueKeyPrefix}${threadId}`;
  }

  private scheduleFlush(threadId: string): void {
    const batch = this.pendingByThread.get(threadId);
    // Fixed window: a pending timer is kept, so a busy thread still writes at most every flushDelayMs.
    if (!batch || batch.timer) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      void this.flushPending(this.queueKey(threadId), (key, operation) => this.queue.enqueue(key, operation))
        .catch(() => console.warn('[AgentThreadTokenUsageService] Deferred usage flush failed; samples remain buffered.'));
    }, AgentThreadTokenUsageService.flushDelayMs);
  }

  private async flushPending(key: string | undefined, enqueue: UsageWriteQueueDrainEnqueue): Promise<void> {
    const prefix = AgentThreadTokenUsageService.queueKeyPrefix;
    const threadIds = key === undefined
      ? [...this.pendingByThread.keys()]
      : key.startsWith(prefix) ? [key.slice(prefix.length)] : [];
    const results = await Promise.allSettled(threadIds.map(threadId => this.flushThread(threadId, enqueue)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  private async flushThread(threadId: string, enqueue: UsageWriteQueueDrainEnqueue): Promise<void> {
    const batch = this.pendingByThread.get(threadId);
    if (!batch) return;
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = undefined;
    this.pendingByThread.delete(threadId);

    try {
      await enqueue(this.queueKey(threadId), async() => {
        let current = this.state(await this.repository.read(threadId), threadId);
        for (const sample of batch.samples) current = this.add(current, sample);
        await this.repository.write(threadId, current);
      });
    } catch (error) {
      this.restoreBatch(threadId, batch);
      throw error;
    }
  }

  private restoreBatch(threadId: string, failedBatch: PendingAgentThreadUsageBatch): void {
    const newerBatch = this.pendingByThread.get(threadId);
    if (!newerBatch) {
      this.pendingByThread.set(threadId, failedBatch);
      return;
    }
    newerBatch.samples = [...failedBatch.samples, ...newerBatch.samples];
  }
}
