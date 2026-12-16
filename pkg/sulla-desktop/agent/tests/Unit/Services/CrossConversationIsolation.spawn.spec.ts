// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * A VM job spawned from inside a container chat's turn runs through the real spawn_agent task
 * runner. Its turn must not inherit the spawner's container runtime (DelegatedTurnScope).
 */

import '../../Support/TestHomeEnv';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestDatabase } from '../../Support/TestDatabase';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { modelRouter, recommendedState } from '../../../languagemodels/modelRouter';
import { ReturnResultWorker } from '../../../tools/agents/return_result';
import { SpawnAgentWorker } from '../../../tools/agents/spawn_agent';
import { TurnOutputCounter } from '../../../services/TurnOutputCounter';
import { currentAgentContainerRuntime, withAgentContainerRuntime } from '../../../services/AgentContainerRuntimeRegistry';
import type { AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';

vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));
vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

const chatA: AgentContainerRuntimeBinding = {
  podId: 'pod-chat-A', subject: 'u', agentId: 'sulla-desktop', jobId: 'chat-thread-A', threadId: 'thread-A',
  deviceId: 'd', workspacePath: '/workspace',
};

dbDescribe('VM job spawned inside a container chat turn (real task runner, real Postgres)', () => {
  const database = new TestDatabase();
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let GraphRegistry: typeof import('../../../services/GraphRegistry').GraphRegistry;
  let agentDefinitionService: typeof import('../../../services/AgentDefinitionService').agentDefinitionService;

  beforeAll(async() => {
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-cross-conversation-spawn-'));
    SullaSettingsModel.setFallbackFilePath(join(settingsDirectory, 'settings.json'));
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    await database.applyMigrations();
    registry = await import('../../../tools/agents/jobRegistry');
    GraphRegistry = (await import('../../../services/GraphRegistry')).GraphRegistry;
    agentDefinitionService = (await import('../../../services/AgentDefinitionService')).agentDefinitionService;
  }, 60_000);
  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });
  afterEach(() => vi.restoreAllMocks());

  /** The container chat (thread-A) calling spawn_agent from inside its own turn. */
  class ChatASpawner extends SpawnAgentWorker {
    spawn(input: unknown) {
      this.setState({ metadata: { threadId: 'thread-A', wsChannel: 'sulla-desktop' } } as any);
      return this.runValidated(input as any);
    }
  }
  class ReturnHarness extends ReturnResultWorker {
    runHarness(threadId: string) { this.setState({ metadata: { threadId } } as any); return this._validatedCall({ result: { ok: true }, summary: 'done' }) }
  }

  // risk: tenant isolation. A delegated VM job's turn running with the spawning chat's pod, shell and tool identity.
  it('runs the VM job turn with no container runtime', async() => {
    vi.spyOn(agentDefinitionService, 'findBySlug').mockResolvedValue({ slug: 'codex-sol-worker', enabled: true, status: 'production', run_location: 'vm' } as any);
    vi.spyOn(modelRouter, 'getEditableState').mockResolvedValue(recommendedState());
    let threadId = '';
    const seen: Array<AgentContainerRuntimeBinding | undefined> = [];
    const state: any = { metadata: { wsChannel: 'codex-sol-worker', options: {}, agent: {}, cycleComplete: false }, messages: [] };
    const graph = { execute: vi.fn(async() => {
      seen.push(currentAgentContainerRuntime());
      await new ReturnHarness().runHarness(threadId);
      state.messages.push({ role: 'assistant', content: 'contract returned' });
      new TurnOutputCounter(state.metadata).record();
      state.metadata.cycleComplete = true;
      return state;
    }) };
    vi.spyOn(GraphRegistry, 'getOrCreateAgentGraph').mockImplementation((async(_channel: string, id: string) => {
      threadId = id;
      state.metadata.threadId = id;
      return { graph, state };
    }) as any);
    vi.spyOn(GraphRegistry, 'get').mockImplementation((id: string) => id === threadId ? { graph, state } as any : null);

    const response = await withAgentContainerRuntime(chatA, () => new ChatASpawner().spawn({
      tasks: [{ agentId: 'codex-sol-worker', label: 'vm job', prompt: 'do the work', contract: { name: 'r', schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false } } }],
      async: true,
    }));
    const { jobId } = JSON.parse(response.responseString!);

    await vi.waitFor(async() => expect((await registry.getJob(jobId))?.status).toBe('completed'), { timeout: 5_000, interval: 10 });
    expect(graph.execute).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([undefined]);
  });
});
