// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  DomainWriterGraphRunner, DomainWriterRunRequest, DomainWriterRunResult,
  WriterContextUsageProbe, WriterEnabledGate, WriterLogger, WriterProviderSessionDropper, WriterTimerPort,
} from './DomainWriterContracts';

/*
 * Runtime adapters for the domain writers. Every heavy dependency is imported
 * lazily: nodes/Graph.ts imports the inbox provider, so a static import of
 * GraphRegistry here would be an import cycle.
 */

/**
 * Runs one writer turn on the subconscious graph with the writer's stable
 * thread id. Every run has a hard deadline (well below the inbox lease) and
 * follows the writer's stop signal: either aborts the model call through the
 * graph's AbortController and rejects, so a hung provider call can never hold
 * the writer forever. The writer treats the rejection as a failed thread.
 */
export class GraphRegistryDomainWriterRunner implements DomainWriterGraphRunner {
  static readonly DEFAULT_RUN_TIMEOUT_MS = 8 * 60_000;

  constructor(
    private readonly maxIterations = 12,
    private readonly runTimeoutMs = GraphRegistryDomainWriterRunner.DEFAULT_RUN_TIMEOUT_MS,
    private readonly timers: WriterTimerPort = new NodeWriterTimers(),
  ) {}

  async run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    if (request.signal?.aborted) throw new Error(`memory writer run for ${ request.domain } was stopped`);
    const abort = new AbortController();
    let reason = `memory writer run for ${ request.domain } was stopped`;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort.signal.addEventListener('abort', () => reject(new Error(reason)), { once: true });
    });
    aborted.catch(() => undefined);
    const onStop = () => abort.abort();
    request.signal?.addEventListener('abort', onStop, { once: true });
    const timer = this.timers.set(() => {
      reason = `memory writer run for ${ request.domain } timed out after ${ this.runTimeoutMs }ms`;
      abort.abort();
    }, this.runTimeoutMs);

    try {
      const { GraphRegistry } = await import('../../services/GraphRegistry');
      const { graph, state } = await Promise.race([GraphRegistry.createDomainMemoryWriter({
        domain:       request.domain,
        threadId:     request.threadId,
        systemPrompt: request.systemPrompt,
        userMessage:  request.userMessage,
        tools:        [...request.tools],
        abort,
      }), aborted]);
      const finished = await Promise.race([graph.execute(state, 'subconscious', { maxIterations: this.maxIterations }), aborted]);
      // A run that resolved after its abort is not trusted as reviewed.
      if (abort.signal.aborted) throw new Error(reason);
      const metadata = (finished?.metadata ?? state.metadata) as Record<string, unknown>;
      const messages = (finished?.messages ?? state.messages) as Array<{ role?: string; content?: unknown }>;

      return {
        completed:         messages.some(message => message?.role === 'assistant' && typeof message.content === 'string' && message.content.trim() !== ''),
        providerCompacted: typeof metadata.cliCompactedAt === 'number',
      };
    } finally {
      this.timers.clear(timer);
      request.signal?.removeEventListener('abort', onStop);
    }
  }
}

/**
 * The memoryEngine switch as seen by the writers: false once it is flipped to
 * 'v7', so running writers stop draining without an app restart. Lazy import
 * keeps the settings model out of the writer's static import graph.
 */
export class MemoryEngineWriterGate implements WriterEnabledGate {
  async isEnabled(): Promise<boolean> {
    const { memoryEngineSetting } = await import('../MemoryEngineSetting');

    return (await memoryEngineSetting.resolve()).multiDomainActive;
  }
}

interface UsageSnapshot { turns: number; inputTokens: number }

/**
 * Latest prompt size of a writer thread from the per-turn provider usage
 * samples (AgentThreadTokenUsageService). Each provider turn on a resumed
 * session re-sends the whole context, so the prompt tokens of the turns since
 * the previous reading, divided by their count, estimate the current context.
 * Over-reporting only resets earlier; it never compacts.
 */
export class ThreadTokenUsageProbe implements WriterContextUsageProbe {
  private readonly previous = new Map<string, UsageSnapshot>();

  constructor(private readonly readSummary?: (threadId: string) => Promise<UsageSnapshot>) {}

  async lastPromptTokens(threadId: string): Promise<number | null> {
    const current = await this.summary(threadId);
    const before = this.previous.get(threadId) ?? { turns: 0, inputTokens: 0 };
    this.previous.set(threadId, current);
    const turns = current.turns - before.turns;
    if (turns <= 0) return null;

    return Math.max(0, Math.round((current.inputTokens - before.inputTokens) / turns));
  }

  private async summary(threadId: string): Promise<UsageSnapshot> {
    if (this.readSummary) return this.readSummary(threadId);
    const { getAgentThreadTokenUsageSummary } = await import('../../usage/providerUsage');
    const summary = await getAgentThreadTokenUsageSummary(threadId);

    return { turns: summary.turns, inputTokens: summary.inputTokens };
  }
}

/**
 * Forgets the stored Claude Code session of a retired writer thread. Codex
 * keys its session on <thread>@<model>; that entry is never read again once
 * the thread id rotates and expires with the store TTL.
 */
export class ProviderSessionStoreDropper implements WriterProviderSessionDropper {
  async drop(threadId: string): Promise<void> {
    const { providerSessionStore } = await import('../../languagemodels/providerSessionStore');
    await providerSessionStore.delete(`claude_code_session:${ threadId }`);
  }
}

/** Node timers, unref'd so a retry timer never keeps the process alive. */
export class NodeWriterTimers implements WriterTimerPort {
  set(callback: () => void, delayMs: number): unknown {
    const handle = setTimeout(callback, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clear(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

/** Sends every writer/inbox event to each target: the memoryWriter.log file topic and the console. */
export class TeeWriterLogger implements WriterLogger {
  private readonly targets: readonly WriterLogger[];

  constructor(...targets: WriterLogger[]) {
    this.targets = targets;
  }

  info(...args: unknown[]): void {
    for (const target of this.targets) target.info(...args);
  }

  warn(...args: unknown[]): void {
    for (const target of this.targets) target.warn(...args);
  }
}
