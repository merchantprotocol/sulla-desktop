// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Integration of the container-shrink stories at startup. The
// 'agent-workspace-lifecycle-bindings' registration must hand the launcher the
// SAME removal gate the prune pass and idle reclaim use (else a wake races a
// removal) and the deps before-stop hook (else park/finish never frees deps,
// C1). There is no saved-workspace lookup any more: a removed container simply
// gets a fresh one on wake.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: (name: string) => `/nonexistent/${ name }` };
  return { app, default: { app } };
});
vi.mock('@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory', () => {
  const hook = { beforeStop: async() => undefined };
  return { AgentDependencyReclaimRegistry: { beforeStopHook: () => hook } };
});
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({ getBackendGraphWebSocketService: vi.fn() }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { waitForReady: vi.fn(), end: vi.fn() } }));
vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: { waitForReady: vi.fn(), close: vi.fn(), onReady: vi.fn(() => () => {}) } }));
vi.mock('@pkg/agent/database/DatabaseManager', () => ({ getDatabaseManager: vi.fn() }));
// Mac Link's cloud route imports the whole cloud/window graph; registration never calls it.
vi.mock('@pkg/main/cloud/cloudLifecycle', () => ({}));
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

import { redisClient } from '@pkg/agent/database/RedisClient';
import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { AgentContainerWakeBindings, agentContainerWakeBindings } from '@pkg/agent/services/AgentContainerWakeBindings';
import { AgentDependencyReclaimRegistry } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory';
import { AgentWorkspaceRemovalGate, AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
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

describe('agent-workspace-lifecycle-bindings registration', () => {
  afterEach(async() => {
    await bindingsService().service.stop();
    agentContainerWakeBindings.useRemovalGate(AgentWorkspaceRemovalGateRegistry.shared());
  });

  // risk: race — the launcher and the prune pass must share one per-hash gate.
  it('binds the shared removal gate the prune pass and idle reclaim use', async() => {
    const { service } = bindingsService();
    // A test (or stale wiring) swapped in another gate; startup must restore the shared one.
    agentContainerWakeBindings.useRemovalGate(new AgentWorkspaceRemovalGate());
    expect(agentContainerWakeBindings.removalGate).not.toBe(AgentWorkspaceRemovalGateRegistry.shared());

    await service.start();

    expect(agentContainerWakeBindings.removalGate).toBe(AgentWorkspaceRemovalGateRegistry.shared());
  });

  // risk: race — a launch before the startup binding already serialises with the remover on the shared gate.
  it('defaults a fresh wake binding to the shared removal gate', () => {
    expect(new AgentContainerWakeBindings().removalGate).toBe(AgentWorkspaceRemovalGateRegistry.shared());
  });

  // risk: business logic (C1) — park/finish runs the deps before-stop hook; stop unbinds it.
  it('binds the dependency before-stop hook and clears it on stop', async() => {
    const { service } = bindingsService();
    expect(agentContainerWakeBindings.beforeStopHook).toBeUndefined();

    await service.start();
    expect(agentContainerWakeBindings.beforeStopHook).toBe(AgentDependencyReclaimRegistry.beforeStopHook());

    await service.stop();
    expect(agentContainerWakeBindings.beforeStopHook).toBeUndefined();
  });

  // risk: startup ordering — the pruner and idle reclaim only start after the bindings exist.
  it('starts the pruner and dependency reclaim after the bindings', () => {
    const { lifecycle, service } = bindingsService();

    expect(service.deps).toEqual(['database-manager']);
    expect(lifecycle.services.get('agent-container-pruner')?.deps).toContain('agent-workspace-lifecycle-bindings');
    expect(lifecycle.services.get('agent-dependency-reclaim')?.deps).toContain('agent-workspace-lifecycle-bindings');
  });
});

// Story: The main process keeps every running chat's tools authorized, and nothing does so just by being imported
// Asked: 2026-12-26 · Source: Jonathon, "sulla desktop chats dont have access to their tools"
// Catches: the live-capability mirror being claimed at import time (every renderer wipes it) or never claimed at startup
describe('live capability mirror ownership', () => {
  it('is claimed when the main process starts its tool host, not when the module loads', async() => {
    vi.mocked(getMCPServerHost).mockReturnValue({ start: vi.fn(async() => {}), stop: vi.fn(async() => {}) } as any);
    const { lifecycle } = bindingsService();
    expect(redisClient.onReady).not.toHaveBeenCalled();

    await lifecycle.services.get('mcp-server-host')!.start();

    expect(redisClient.onReady).toHaveBeenCalledTimes(1);
  });
});
