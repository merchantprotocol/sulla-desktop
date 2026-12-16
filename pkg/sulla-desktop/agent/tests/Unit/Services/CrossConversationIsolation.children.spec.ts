// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * In-process child graphs built by the real constructors (subconscious summarizer, workflow
 * Playbook sub-agents) must be accepted by the container ownership guard inside their parent's
 * container, and refused inside any other conversation's container.
 */

import { describe, expect, it, vi } from 'vitest';

const sub = vi.hoisted(() => ({ minted: [] as unknown[], errors: [] as unknown[] }));

vi.mock('electron', () => ({}));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('@pkg/agent/nodes/Graph', () => ({
  createAgentGraph: () => ({}),
  createHeartbeatGraph: () => ({}),
  createSubconsciousGraph: () => ({}),
}));
vi.mock('@pkg/agent/nodes/ThreadStateStore', () => ({ loadThreadState: async() => undefined, saveThreadState: async() => undefined }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async() => '' } }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { findBySlug: async() => null } }));
vi.mock('@pkg/agent/tools/registry', () => ({ toolRegistry: { convertToolToLLM: async(name: string) => ({ name }), registerManifests: () => undefined } }));
vi.mock('@pkg/agent/database/models/ConversationThreadStore', () => ({ ConversationThreadStore: { saveThreadState: async() => undefined } }));
vi.mock('@pkg/utils/logging', () => ({
  default: { background: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() } },
}));

import {
  AgentContainerRuntimeRegistry, ContainerExecutionContextFactory, withAgentContainerRuntime,
} from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { AgentContainerOwnershipError, AgentContainerOwnershipGuard } from '@pkg/agent/services/AgentContainerOwnership';
import type { AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';
import { PlaybookController } from '@pkg/agent/controllers/PlaybookController';

const runtimeFor = (threadId: string): AgentContainerRuntimeBinding => ({
  podId: `pod-${ threadId }`, subject: 'u', agentId: 'sulla-desktop', jobId: `chat-${ threadId }`, threadId,
  deviceId: 'd', workspacePath: '/workspace',
});

/** Mints a tool identity for a child state the way MCP/ExecWorker session registration does. */
class ChildIdentityMinter {
  private readonly registry = new AgentContainerRuntimeRegistry();
  private readonly factory = new ContainerExecutionContextFactory(() => this.registry.current(), undefined, new AgentContainerOwnershipGuard(() => undefined));
  mintUnder(runtime: AgentContainerRuntimeBinding, state: any) {
    return this.registry.withRuntime(runtime, () => this.factory.create(state, 60_000));
  }
}

const chatState = (threadId: string) => ({
  messages: [{ role: 'user', content: 'hello' }],
  metadata: { threadId, conversationId: threadId, wsChannel: 'sulla-desktop', options: {} },
}) as any;

describe('subconscious graphs inside their parent container', () => {
  // risk: memory/summarization silently break in every container chat whose subconscious slot is a CLI provider.
  it('a summarizer built for chat A mints identity under A\'s runtime and is refused under B\'s', async() => {
    const { state } = await GraphRegistry.createSummarizer(chatState('thread-A'));
    expect(String(state.metadata.threadId)).toMatch(/^subconscious_/);
    expect((state.metadata as any).containerOwnerThreadId).toBe('thread-A');
    const minter = new ChildIdentityMinter();
    expect(minter.mintUnder(runtimeFor('thread-A'), state)?.thread_id).toBe('thread-A');
    expect(() => minter.mintUnder(runtimeFor('thread-B'), state)).toThrow(AgentContainerOwnershipError);
  });
});

describe('workflow Playbook sub-agents inside the chat container', () => {
  // risk: every claude-code/codex workflow node in a container chat throws instead of running.
  it('a workflow-playbook child of chat A mints identity under A\'s runtime and is refused under B\'s', async() => {
    const minter = new ChildIdentityMinter();
    const childState: any = { messages: [], metadata: { wsChannel: 'worker' } };
    const outcome = { minted: undefined as unknown, foreign: undefined as unknown };
    const graph = {
      execute: vi.fn(async(state: any) => {
        outcome.minted = minter.mintUnder(runtimeFor('thread-A'), state)?.thread_id;
        try { minter.mintUnder(runtimeFor('thread-B'), state) } catch (error) { outcome.foreign = error }
        state.metadata.agent = { status: 'done' };
        state.metadata.finalSummary = 'ok';
        return state;
      }),
    };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockImplementation(async(_channel: string, threadId: string) => {
      childState.metadata.threadId = threadId;
      return { graph, state: childState } as any;
    });
    const controller = new PlaybookController<any>({ execute: vi.fn(), getEntryPoint: () => 'input_handler' } as any);

    const result = await withAgentContainerRuntime(runtimeFor('thread-A'), () => (controller as any).executeSubAgentUntracked(
      chatState('thread-A'), 'node-1', 'worker', 'do the task', {},
    ));

    expect(String(childState.metadata.threadId)).toMatch(/^workflow-playbook-node-1-/);
    expect(childState.metadata.containerOwnerThreadId).toBe('thread-A');
    expect(outcome.minted).toBe('thread-A');
    expect(outcome.foreign).toBeInstanceOf(AgentContainerOwnershipError);
    expect(result.contractStatus).toBe('done');
  });
});
