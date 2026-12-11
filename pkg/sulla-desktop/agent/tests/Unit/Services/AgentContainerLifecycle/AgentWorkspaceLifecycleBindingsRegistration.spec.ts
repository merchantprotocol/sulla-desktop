// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Integration of the container-shrink stories at startup. The
// 'agent-workspace-lifecycle-bindings' registration must hand the launcher the
// SAME removal gate the prune pass and idle reclaim use (else a wake races a
// removal), a lookup over the SAME saved-workspace records the prune pass
// writes (else a removed container wakes with an empty checkout, C3), and the
// deps before-stop hook (else park/finish never frees deps, C2/C4).

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => {
  const app = { getPath: (name: string) => (name === 'userData' ? userData.dir : `/nonexistent/${ name }`) };
  return { app, default: { app } };
});
vi.mock('@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory', () => {
  const hook = { beforeStop: async() => undefined };
  return { AgentDependencyReclaimRegistry: { beforeStopHook: () => hook } };
});
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({ getBackendGraphWebSocketService: vi.fn() }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { waitForReady: vi.fn(), end: vi.fn() } }));
vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: { waitForReady: vi.fn(), close: vi.fn() } }));
vi.mock('@pkg/agent/database/DatabaseManager', () => ({ getDatabaseManager: vi.fn() }));
vi.mock('@pkg/agent/services/SchedulerService', () => ({ getSchedulerService: vi.fn() }));
vi.mock('@pkg/agent/services/HeartbeatService', () => ({ getHeartbeatService: vi.fn() }));
vi.mock('@pkg/agent/services/WorkflowSchedulerService', () => ({ getWorkflowSchedulerService: vi.fn() }));
vi.mock('@pkg/agent/services/WorkflowContainerEventBridge', () => ({ getWorkflowContainerEventBridge: vi.fn() }));
vi.mock('@pkg/main/chatCompletionsServer', () => ({ ChatCompletionsServer: { STOP_TIMEOUT_MS: 20_000 }, getChatCompletionsServer: vi.fn() }));
vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: vi.fn() }));
vi.mock('@pkg/main/HeadlessBrowserReaper', () => ({ headlessBrowserReaper: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('@pkg/main/sullaFilesWatcher', () => ({
  getSullaFilesWatcher: () => ({ startupStatus: () => ({ ready: false, filesUnlocked: false }) }),
}));
vi.mock('@pkg/agent/integrations', () => ({ SullaIntegrations: vi.fn() }));

import { agentWorkspaceRestoreBindings } from '@pkg/agent/services/AgentWorkspaceRestorePorts';
import { AgentDependencyReclaimRegistry } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory';
import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY, AgentWorkspaceSaveRecordStore } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveRecordStore';
import type { SavedWorkspaceRecord } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveTypes';
import { ApplicationServiceRegistrations } from '@pkg/main/startup/ApplicationServiceRegistrations';

type Hook = () => Promise<void>;

class CapturingLifecycle {
  readonly services = new Map<string, { deps: string[]; start: Hook; stop: Hook }>();

  registerOnce(name: string, deps: string[], start: Hook, stop: Hook): void {
    this.services.set(name, { deps, start, stop });
  }
}

function bindingsService() {
  const lifecycle = new CapturingLifecycle();
  new ApplicationServiceRegistrations().register(lifecycle as any);
  const service = lifecycle.services.get('agent-workspace-lifecycle-bindings');
  if (!service) throw new Error('agent-workspace-lifecycle-bindings is not registered');
  return { lifecycle, service };
}

const HASH = 'persist-hash-42';
const record: SavedWorkspaceRecord = {
  persistenceHash: HASH,
  kind:            'delegated',
  jobId:           'agent-job-1',
  taskIndex:       0,
  repos:           [{ relativePath: 'repo', remoteUrl: 'https://github.com/example/repo', branch: 'sulla/wip/agent-job-1', head: 'a'.repeat(40) }],
  savedAt:         '2026-12-11T12:00:00.000Z',
  reason:          'parked',
};

describe('agent-workspace-lifecycle-bindings registration', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'lifecycle-bindings-'));

  beforeEach(() => { userData.dir = mkdtempSync(path.join(root, 'userData-')) });
  afterEach(async() => { await bindingsService().service.stop() });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // risk: race — the launcher and the prune pass must share one per-hash gate.
  it('binds the shared removal gate the prune pass and idle reclaim use', async() => {
    const { service } = bindingsService();
    expect(agentWorkspaceRestoreBindings.removalGate).not.toBe(AgentWorkspaceRemovalGateRegistry.shared());

    await service.start();

    expect(agentWorkspaceRestoreBindings.removalGate).toBe(AgentWorkspaceRemovalGateRegistry.shared());
  });

  // risk: data accuracy (C3) — a record the prune pass saved under userData is what the wake path finds.
  it('binds a lookup over the saved-workspace records the prune pass writes', async() => {
    const { service } = bindingsService();
    // Same construction as AgentContainerPruneRuntimeFactory: <userData>/<record dir>.
    await new AgentWorkspaceSaveRecordStore(path.join(userData.dir, AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY)).write(record);

    await service.start();

    expect(agentWorkspaceRestoreBindings.lookup).toBeInstanceOf(AgentWorkspaceSaveRecordStore);
    expect(await agentWorkspaceRestoreBindings.lookup.find(HASH)).toEqual(record);
    expect(await agentWorkspaceRestoreBindings.lookup.find('other-hash')).toBeNull();
  });

  // risk: business logic (C2/C4) — park/finish runs the deps before-stop hook; stop unbinds it.
  it('binds the dependency before-stop hook and clears it on stop', async() => {
    const { service } = bindingsService();
    expect(agentWorkspaceRestoreBindings.beforeStopHook).toBeUndefined();

    await service.start();
    expect(agentWorkspaceRestoreBindings.beforeStopHook).toBe(AgentDependencyReclaimRegistry.beforeStopHook());

    await service.stop();
    expect(agentWorkspaceRestoreBindings.beforeStopHook).toBeUndefined();
  });

  // risk: startup ordering — the pruner and idle reclaim only start after the bindings exist.
  it('starts the pruner and dependency reclaim after the bindings', () => {
    const { lifecycle, service } = bindingsService();

    expect(service.deps).toEqual(['database-manager']);
    expect(lifecycle.services.get('agent-container-pruner')?.deps).toContain('agent-workspace-lifecycle-bindings');
    expect(lifecycle.services.get('agent-dependency-reclaim')?.deps).toContain('agent-workspace-lifecycle-bindings');
  });
});
