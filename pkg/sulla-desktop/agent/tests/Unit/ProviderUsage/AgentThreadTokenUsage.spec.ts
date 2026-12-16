// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { PricingCatalog } from '../../../app/Services/ProviderUsage/PricingCatalog';
import {
  AgentThreadTokenUsageService,
  SettingsAgentThreadTokenUsageRepository,
  type AgentThreadTokenUsageRepository,
  type AgentThreadTokenUsageSettingsStore,
  type AgentThreadTokenUsageState,
} from '../../../app/Services/ProviderUsage/AgentThreadTokenUsageService';
import { UsageRecordCodec } from '../../../app/Services/ProviderUsage/UsageRecordCodec';
import { UsageWriteQueue } from '../../../app/Services/ProviderUsage/UsageWriteQueue';
import { UsageRecorder } from '../../../languagemodels/UsageRecorder';
import type { AgentTokenUsageSample } from '@pkg/shared/agentThreadTokenUsage';

class MemoryUsageRepository implements AgentThreadTokenUsageRepository {
  readonly reads: string[] = [];
  readonly writes: AgentThreadTokenUsageState[] = [];
  failNextWrite = false;
  private readonly values = new Map<string, unknown>();

  async read(threadId: string): Promise<unknown> {
    this.reads.push(threadId);
    return this.values.get(threadId) ?? null;
  }

  async write(threadId: string, state: AgentThreadTokenUsageState): Promise<void> {
    this.writes.push({ ...state, providers: [...state.providers] });
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('synthetic usage write failure');
    }
    this.values.set(threadId, { ...state, providers: [...state.providers] });
  }

  seed(threadId: string, state: unknown): void { this.values.set(threadId, state) }
}

class MemorySettingsStore implements AgentThreadTokenUsageSettingsStore {
  readonly reads: string[] = [];
  readonly values = new Map<string, string>();
  async setting(key: string, fallback: unknown): Promise<unknown> {
    this.reads.push(key);
    return this.values.get(key) ?? fallback;
  }
  async saveSetting(key: string, value: string): Promise<void> { this.values.set(key, value) }
}

const sample = (overrides: Partial<AgentTokenUsageSample> = {}): AgentTokenUsageSample => ({
  provider: 'claude-code',
  threadId: 'worker-thread-a',
  model: 'claude-opus-5-5',
  sessionMode: 'new',
  inputTokens: 100,
  cachedInputTokens: 900,
  cacheWriteInputTokens: 50,
  outputTokens: 20,
  reasoningTokens: 0,
  ...overrides,
});

const createService = (repository: AgentThreadTokenUsageRepository, queue = new UsageWriteQueue()) => {
  queue.start();
  return { queue, service: new AgentThreadTokenUsageService(repository, queue, new PricingCatalog(new UsageRecordCodec())) };
};

describe('AgentThreadTokenUsageService', () => {
  // Story: Token usage stops hammering settings without changing totals (Jonathon, 2026-12-10, DB hot paths brief).
  it('batches a window into one write and summary drains the exact totals', async() => {
    const repository = new MemoryUsageRepository();
    const { service } = createService(repository);
    await Promise.all(Array.from({ length: 12 }, (_, index) => service.record(sample({
      sessionMode: index === 0 ? 'new' : 'resume',
      inputTokens: index + 1,
      cachedInputTokens: 2,
      cacheWriteInputTokens: 3,
      outputTokens: 4,
      reasoningTokens: 1,
    }))));

    expect(repository.writes).toHaveLength(0);
    expect(await service.summary('worker-thread-a')).toMatchObject({
      turns: 12,
      freshInputTokens: 78,
      cacheReadTokens: 24,
      cacheWriteTokens: 36,
      inputTokens: 138,
      outputTokens: 48,
      reasoningTokens: 12,
      newSessions: 1,
      resumedSessions: 11,
    });
    expect(repository.writes).toHaveLength(1);
  });

  // Story: Token usage stops hammering settings without losing samples after a failed write (Jonathon, 2026-12-10, DB hot paths brief).
  it('retains a failed batch and writes every sample exactly once on the next drain', async() => {
    const repository = new MemoryUsageRepository();
    repository.failNextWrite = true;
    const { service } = createService(repository);
    await service.record(sample({ inputTokens: 7, cachedInputTokens: 11, cacheWriteInputTokens: 13, outputTokens: 17 }));
    await service.record(sample({ sessionMode: 'resume', inputTokens: 19, cachedInputTokens: 23, cacheWriteInputTokens: 29, outputTokens: 31 }));

    await expect(service.summary('worker-thread-a')).rejects.toThrow('synthetic usage write failure');
    expect(await service.summary('worker-thread-a')).toMatchObject({
      turns: 2,
      freshInputTokens: 26,
      cacheReadTokens: 34,
      cacheWriteTokens: 42,
      inputTokens: 102,
      outputTokens: 48,
      newSessions: 1,
      resumedSessions: 1,
    });
    expect(repository.writes).toHaveLength(2);
    expect(repository.writes[1]).toMatchObject({ turns: 2, freshInputTokens: 26, cacheReadTokens: 34, cacheWriteTokens: 42 });
  });

  // Story: Token usage shutdown drains buffered samples (Jonathon, 2026-12-10, DB hot paths brief).
  it('stop drains buffered samples before the queue stops accepting writes', async() => {
    const repository = new MemoryUsageRepository();
    const { queue, service } = createService(repository);
    await service.record(sample({ inputTokens: 5, cachedInputTokens: 7, cacheWriteInputTokens: 11, outputTokens: 13 }));

    await queue.stop();

    expect(repository.writes).toHaveLength(1);
    expect(repository.writes[0]).toMatchObject({
      turns: 1,
      freshInputTokens: 5,
      cacheReadTokens: 7,
      cacheWriteTokens: 11,
      outputTokens: 13,
    });
  });

  it('persists through one deterministic indexed settings key per thread', async() => {
    // risk: persistence and isolation — one thread's read must address one durable key, not scan an agent list.
    const settings = new MemorySettingsStore();
    const repository = new SettingsAgentThreadTokenUsageRepository(settings);
    const state: AgentThreadTokenUsageState = {
      version: 1, threadId: 'worker-thread-a', providers: ['claude-code'], turns: 1,
      freshInputTokens: 3, cacheReadTokens: 7, cacheWriteTokens: 0, outputTokens: 1,
      reasoningTokens: 0, estimatedCostUsd: 0.01, newSessions: 1, resumedSessions: 0,
    };
    await repository.write('worker-thread-a', state);
    await repository.write('worker-thread-b', { ...state, threadId: 'worker-thread-b' });
    const restartedRepository = new SettingsAgentThreadTokenUsageRepository(settings);
    expect(await restartedRepository.read('worker-thread-a')).toBe(JSON.stringify(state));
    expect(settings.reads).toHaveLength(1);
    expect([...settings.values.keys()]).toEqual([
      expect.stringMatching(/^agent-thread-token-usage-v1:[a-f0-9]{64}$/),
      expect.stringMatching(/^agent-thread-token-usage-v1:[a-f0-9]{64}$/),
    ]);
    expect([...settings.values.keys()].some(key => key.includes('worker-thread'))).toBe(false);
  });

  it('returns a zeroed summary for a thread with no recorded turns', async() => {
    // risk: empty-state correctness — a newly spawned worker must resolve without storage errors or phantom usage.
    const { service } = createService(new MemoryUsageRepository());
    expect(await service.summary('new-worker-thread')).toEqual({
      threadId: 'new-worker-thread', provider: null, turns: 0, inputTokens: 0,
      freshInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
      reasoningTokens: 0, estimatedCostUsd: 0, cacheHitRate: 0, newSessions: 0, resumedSessions: 0,
    });
  });

  it('aggregates Claude cache buckets and session modes per thread, surviving a service restart', async() => {
    // risk: data accuracy — totals, session modes and estimates must match the recorded provider samples.
    const repository = new MemoryUsageRepository();
    const { service } = createService(repository);
    await service.record(sample());
    await service.record(sample({ sessionMode: 'resume', inputTokens: 30, cachedInputTokens: 70, cacheWriteInputTokens: 0, outputTokens: 10 }));
    await service.record(sample({ threadId: 'worker-thread-b', inputTokens: 7, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2 }));

    const result = await service.summary('worker-thread-a');
    expect(result).toMatchObject({
      threadId: 'worker-thread-a', provider: 'claude-code', turns: 2, inputTokens: 1_150,
      freshInputTokens: 130, cacheReadTokens: 970, cacheWriteTokens: 50, outputTokens: 30,
      newSessions: 1, resumedSessions: 1, cacheHitRate: 970 / 1_150,
    });
    expect(result.estimatedCostUsd).toBeCloseTo(
      (130 * 5 + 970 * 0.5 + 50 * 6.25 + 30 * 25) / 1_000_000,
    );
    expect((await service.summary('worker-thread-b')).inputTokens).toBe(7);

    const restarted = createService(repository).service;
    expect(await restarted.summary('worker-thread-a')).toEqual(result);
    expect(repository.reads.every(threadId => ['worker-thread-a', 'worker-thread-b'].includes(threadId))).toBe(true);
  });

  it('prices Codex fresh and cached input separately without adding reasoning to output cost', async() => {
    // risk: money — Codex input includes cached tokens and reasoning is a subset of billed output.
    const repository = new MemoryUsageRepository();
    const { service } = createService(repository);
    await service.record(sample({
      provider: 'codex', threadId: 'codex-thread', model: 'gpt-5.1-codex', sessionMode: 'resume',
      inputTokens: 412_300, cachedInputTokens: 388_900, cacheWriteInputTokens: 0,
      outputTokens: 21_450, reasoningTokens: 64_020,
    }));

    const result = await service.summary('codex-thread');
    expect(result).toMatchObject({
      provider: 'codex', inputTokens: 412_300, freshInputTokens: 23_400,
      cacheReadTokens: 388_900, outputTokens: 21_450, reasoningTokens: 64_020,
      newSessions: 0, resumedSessions: 1,
    });
    expect(result.estimatedCostUsd).toBeCloseTo((23_400 * 1.25 + 388_900 * 0.125 + 21_450 * 10) / 1_000_000);
    expect(result.estimatedCostUsd).not.toBeCloseTo((23_400 * 1.25 + 388_900 * 0.125 + (21_450 + 64_020) * 10) / 1_000_000);
  });

  it('serializes concurrent updates and treats reseeds as new sessions', async() => {
    // risk: data accuracy — concurrent completed turns must not overwrite each other.
    const repository = new MemoryUsageRepository();
    const { service } = createService(repository);
    await Promise.all(Array.from({ length: 24 }, (_, index) => service.record(sample({
      sessionMode: index === 0 ? 'reseed' : 'resume', inputTokens: 1, cachedInputTokens: 0,
      cacheWriteInputTokens: 0, outputTokens: 0,
    }))));
    expect(await service.summary('worker-thread-a')).toMatchObject({ turns: 24, inputTokens: 24, newSessions: 1, resumedSessions: 23 });
  });

  it('returns only the whitelisted id-and-count contract even if persisted data contains unrelated content', async() => {
    // risk: privacy — corrupt or legacy settings must never expose prompts, messages or secrets through IPC.
    const repository = new MemoryUsageRepository();
    repository.seed('private-thread', {
      version: 1, threadId: 'private-thread', providers: ['codex'], turns: 1,
      freshInputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, outputTokens: 4,
      reasoningTokens: 1, estimatedCostUsd: 0.1, newSessions: 1, resumedSessions: 0,
      prompt: 'do not expose this prompt', message: 'do not expose this message', secret: 'do not expose this secret',
    });
    const { service } = createService(repository);
    const result = await service.summary('private-thread');
    expect(Object.keys(result).sort()).toEqual([
      'cacheHitRate', 'cacheReadTokens', 'cacheWriteTokens', 'estimatedCostUsd', 'freshInputTokens',
      'inputTokens', 'newSessions', 'outputTokens', 'provider', 'reasoningTokens', 'resumedSessions', 'threadId', 'turns',
    ]);
    expect(JSON.stringify(result)).not.toMatch(/prompt|message|secret|do not expose/i);
  });

  it('connects UsageRecorder counters to the chart thread id while keeping provider session ids separate', async() => {
    // risk: privacy and isolation — only selected counters and ids may enter the durable per-thread ledger.
    const repository = new MemoryUsageRepository();
    const { service, queue } = createService(repository);
    const log: string[] = [];
    const recorder = new UsageRecorder(line => log.push(line), value => service.record(value));
    const recorded = recorder.recordCodex({
      input_tokens: 10, cached_input_tokens: 4, output_tokens: 5,
      reasoning_output_tokens: 2, prompt: 'private prompt', response: 'private response',
    }, {
      runId: 'run-1', convId: 'chat-conv', threadId: 'worker-thread-a', sessionId: 'codex-session',
      model: 'gpt-5.1-codex', effort: 'high', sessionMode: 'new',
    });
    await queue.drain();
    expect(recorded).toMatchObject({ threadId: 'worker-thread-a', sessionId: 'codex-session', inputTokens: 10, cachedInputTokens: 4 });
    expect(log[0]).toContain('threadId=worker-thread-a sessionId=codex-session');
    expect(JSON.stringify(recorded)).not.toMatch(/private prompt|private response/);
    expect(await service.summary('worker-thread-a')).toMatchObject({ inputTokens: 10, freshInputTokens: 6, cacheReadTokens: 4, outputTokens: 5, reasoningTokens: 2 });
  });
});
