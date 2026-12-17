// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story S1 — "Managers survive double wake-ups" (Jonathon, 2026-12-15/16, via the Product Owner):
// an orchestrator message that arrives in the runner's park gap (runner owns the thread, no waiter
// yet, delegatedRunActive already false) is delivered to the runner and never dispatches a second turn.

import '../../Support/TestHomeEnv';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { TestDatabase } from '../../Support/TestDatabase';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { AgentOrchestratorMessageFormatter } from '../../../services/AgentOrchestratorMessageFormatter';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../main/SleepPreventionService', () => ({ acquireChatActivity: () => {}, releaseChatActivity: () => {} }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ isInitialized: () => true, getPrimaryProvider: () => 'anthropic' }),
}));

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('wakeParkedAgent for a runner-owned thread in the park gap (real Postgres)', () => {
  const database = new TestDatabase();
  let settingsDirectory: string | undefined;
  let registry: typeof import('../../../tools/agents/jobRegistry');
  let messaging: typeof import('../../../database/models/AgentJobMessagingModel');
  let BackendGraphWebSocketService: typeof import('../../../services/BackendGraphWebSocketService').BackendGraphWebSocketService;
  let GraphRegistry: typeof import('../../../services/GraphRegistry').GraphRegistry;
  let agentJobLifecycle: typeof import('../../../services/AgentJobLifecycleService').agentJobLifecycle;

  beforeAll(async() => {
    settingsDirectory = await mkdtemp(join(tmpdir(), 'sulla-runner-owned-wake-'));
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
    messaging = await import('../../../database/models/AgentJobMessagingModel');
    BackendGraphWebSocketService = (await import('../../../services/BackendGraphWebSocketService')).BackendGraphWebSocketService;
    GraphRegistry = (await import('../../../services/GraphRegistry')).GraphRegistry;
    agentJobLifecycle = (await import('../../../services/AgentJobLifecycleService')).agentJobLifecycle;
  }, 60_000);
  afterAll(async() => {
    await database.dispose();
    if (settingsDirectory) await rm(settingsDirectory, { recursive: true, force: true });
  });
  afterEach(() => vi.restoreAllMocks());

  // Story S1 · asked 2026-12-15/16 by Jonathon via Product Owner · "Managers survive double wake-ups"
  it('injects the message and latches a wake for the runner instead of dispatching a dormant turn', async() => {
    // risk: the double-resume crash — a second manager container launched for a thread whose runner is mid-park
    const channelId = 'sulla-desktop';
    const threadId = 'runner-owned-gap-thread';
    const manager = await registry.createJob(
      [{ agentId: 'coding-manager', label: 'manager', prompt: 'own epic', status: 'running', threadId, depth: 1 }],
      channelId, 'runner-owned-gap-root',
    );
    await registry.parkJobTask(manager.jobId, 0, 1);

    // The runner has cleared delegatedRunActive and is inside parkFor: state exists, no waiter.
    vi.spyOn(GraphRegistry, 'get').mockReturnValue({
      graph: {}, state: { metadata: { threadId, wsChannel: channelId, delegatedRunActive: false }, messages: [] },
    } as any);
    agentJobLifecycle.claimRunner(threadId);

    const instance = Object.create(BackendGraphWebSocketService.prototype);
    (instance as any).orchestratorMessageFormatter = new AgentOrchestratorMessageFormatter();
    (instance as any).activeAborts = new Map();
    (instance as any).dispatchedRuns = new Set();
    const dispatchSpy = vi.spyOn(instance as any, 'dispatchToAgent').mockResolvedValue('accepted');
    const injectSpy = vi.spyOn(instance as any, 'injectActiveParentInput').mockResolvedValue(true);

    const target = (await messaging.AgentJobMessagingModel.targetsForJob(manager.jobId))[0];
    const record = await messaging.AgentJobMessagingModel.queueMessage(target, 'continue');
    try {
      const woken = await instance.wakeParkedAgent(channelId, threadId, 'continue', 'coding-manager', { jobMessageId: record.id, jobMessageThreadId: threadId });

      expect(dispatchSpy, 'no second turn may be dispatched for a runner-owned thread').not.toHaveBeenCalled();
      expect(injectSpy, 'the message must be injected into the runner\'s live state').toHaveBeenCalledOnce();
      expect(woken).toBe(true);
      // the wake was latched: the runner's next waitForWake returns immediately instead of blocking
      await expect(agentJobLifecycle.waitForWake(threadId)).resolves.toBeUndefined();
      expect(agentJobLifecycle.hasLiveWaiter(threadId)).toBe(false);
    } finally {
      agentJobLifecycle.releaseRunner?.(threadId);
    }
  });
});
