// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The eight multi-domain memory writers are global, not owned by the chat whose turn finished.
 * A writer woken from inside a container chat's turn must run with no container runtime at all;
 * otherwise the ownership guard refuses every writer turn (and its retry, forever).
 */

import { AsyncResource } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';

const edges = vi.hoisted(() => ({ writerGraph: undefined as unknown }));
vi.mock('electron', () => ({}));
vi.mock('@pkg/agent/services/GraphRegistry', () => ({
  GraphRegistry: { createDomainMemoryWriter: async(opts: { threadId: string }) => ({
    graph: edges.writerGraph,
    state: { metadata: { threadId: opts.threadId, conversationId: opts.threadId }, messages: [] },
    threadId: opts.threadId,
  }) },
}));

import { currentAgentContainerRuntime, withAgentContainerRuntime } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import type { AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { AgentContainerOwnershipGuard } from '@pkg/agent/services/AgentContainerOwnership';
import { MemoryWriterInboxService } from '@pkg/agent/memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '@pkg/agent/memory/writerInbox/MemoryWriterInboxWakeHub';
import { TurnFinishedMemoryNotifier } from '@pkg/agent/memory/writerInbox/TurnFinishedMemoryNotifier';
import { GraphRegistryDomainWriterRunner } from '@pkg/agent/memory/writers/DomainWriterRuntimeAdapters';

const chatA: AgentContainerRuntimeBinding = {
  podId: 'pod-chat-A', subject: 'u', agentId: 'sulla-desktop', jobId: 'chat-thread-A', threadId: 'thread-A',
  deviceId: 'd', workspacePath: '/workspace',
};
const quiet = { info: () => undefined, warn: () => undefined };

/** Real Node timers carry the arming async context; vi fake timers do not. This one does, and fires on demand. */
class ContextCarryingTimers {
  private readonly armed = new Map<object, () => void>();
  set(callback: () => void): unknown {
    const handle = {};
    this.armed.set(handle, AsyncResource.bind(callback));
    return handle;
  }
  clear(handle: unknown): void { this.armed.delete(handle as object) }
  get size(): number { return this.armed.size }
  fireAll(): void {
    const due = [...this.armed.values()];
    this.armed.clear();
    for (const fire of due) fire();
  }
}

/** What the Claude Code / Codex entry does with a writer turn: the real ownership guard against the ambient runtime. */
class WriterTurnProbe {
  readonly refusals = vi.fn();
  readonly seen: Array<AgentContainerRuntimeBinding | undefined> = [];
  private readonly guard = new AgentContainerOwnershipGuard(this.refusals, () => undefined);
  enter(state: { metadata: Record<string, unknown> }): void {
    const runtime = currentAgentContainerRuntime();
    this.seen.push(runtime);
    this.guard.assertOwns(state as any, runtime);
  }
}

class FakeInboxRepository {
  readonly notify = vi.fn(async() => undefined);
  async reclaimStale() { return [] }
  async counts() { return [] }
}

describe('memory writers woken from a container chat turn', () => {
  // risk: every multi-domain memory writer turn refused (and retried forever) after any container chat turn.
  it('the inbox wake the turn arms runs the writer with no container runtime, and it is not refused', async() => {
    const timers = new ContextCarryingTimers();
    const repository = new FakeInboxRepository();
    const inbox = new MemoryWriterInboxService(
      repository as any, new MemoryWriterInboxWakeHub(timers, Date.now, quiet), {}, quiet,
      { every: () => ({}), cancel: () => undefined },
    );
    const probe = new WriterTurnProbe();
    inbox.subscribe('human', () => probe.enter({ metadata: { threadId: 'memory-writer:human' } }));
    const notifier = new TurnFinishedMemoryNotifier(() => inbox, { injectsObservations: async() => true }, () => 'sulla-desktop', quiet);

    withAgentContainerRuntime(chatA, () => notifier.notifyTurnFinished({ threadId: 'thread-A' }));
    await vi.waitFor(() => expect(timers.size).toBeGreaterThan(0));
    expect(repository.notify).toHaveBeenCalledWith('thread-A', expect.any(Array));
    timers.fireAll();

    expect(probe.seen).toEqual([undefined]);
    expect(probe.refusals).not.toHaveBeenCalled();
  });

  // risk: a writer run reached from any chat-scoped path inherits that chat's pod and is refused.
  it('a writer graph run started inside a chat runtime executes with no container runtime', async() => {
    const probe = new WriterTurnProbe();
    edges.writerGraph = {
      execute: vi.fn(async(state: any) => {
        probe.enter(state);
        state.messages.push({ role: 'assistant', content: 'reviewed' });
        return state;
      }),
    };
    // Writers resolve their subconscious runtime before running (#4105); pin the API lane so this case
    // exercises only the container-runtime isolation.
    const runner = new GraphRegistryDomainWriterRunner({ runtimePolicy: { decide: async() => ({ mode: 'api' }) } as any });

    const result = await withAgentContainerRuntime(chatA, () => runner.run({
      domain: 'human', threadId: 'memory-writer:human', systemPrompt: 'p', userMessage: 'm', tools: [],
    } as any));

    expect(result.completed).toBe(true);
    expect(probe.seen).toEqual([undefined]);
    expect(probe.refusals).not.toHaveBeenCalled();
  });
});
