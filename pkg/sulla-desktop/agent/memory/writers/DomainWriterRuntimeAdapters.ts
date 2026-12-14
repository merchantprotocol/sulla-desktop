// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  DomainWriterGraphRunner, DomainWriterRunRequest, DomainWriterRunResult,
  WriterContextUsageProbe, WriterProviderSessionDropper, WriterTimerPort,
} from './DomainWriterContracts';

/*
 * Runtime adapters for the domain writers. Every heavy dependency is imported
 * lazily: nodes/Graph.ts imports the inbox provider, so a static import of
 * GraphRegistry here would be an import cycle.
 */

/** Runs one writer turn on the subconscious graph with the writer's stable thread id. */
export class GraphRegistryDomainWriterRunner implements DomainWriterGraphRunner {
  constructor(private readonly maxIterations = 12) {}

  async run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    const { GraphRegistry } = await import('../../services/GraphRegistry');
    const { graph, state } = await GraphRegistry.createDomainMemoryWriter({
      domain:       request.domain,
      threadId:     request.threadId,
      systemPrompt: request.systemPrompt,
      userMessage:  request.userMessage,
      tools:        [...request.tools],
    });
    const finished = await graph.execute(state, 'subconscious', { maxIterations: this.maxIterations });
    const metadata = (finished?.metadata ?? state.metadata) as Record<string, unknown>;
    const messages = (finished?.messages ?? state.messages) as Array<{ role?: string; content?: unknown }>;

    return {
      completed:         messages.some(message => message?.role === 'assistant' && typeof message.content === 'string' && message.content.trim() !== ''),
      providerCompacted: typeof metadata.cliCompactedAt === 'number',
    };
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
