// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { launcherCapabilityLiveSet } from '@pkg/agent/services/LauncherCapabilityLiveSet';
import type { ServiceLifecycleManager } from '@pkg/agent/services/ServiceLifecycleManager';
import { getSchedulerService } from '@pkg/agent/services/SchedulerService';
import { getHeartbeatService } from '@pkg/agent/services/HeartbeatService';
import { getWorkflowSchedulerService } from '@pkg/agent/services/WorkflowSchedulerService';
import { getWorkflowContainerEventBridge } from '@pkg/agent/services/WorkflowContainerEventBridge';
import { ChatCompletionsServer, getChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { headlessBrowserReaper } from '@pkg/main/HeadlessBrowserReaper';
import { getSullaFilesWatcher } from '@pkg/main/sullaFilesWatcher';
import { startRemoteChatMacLinkHost, stopRemoteChatMacLinkHost } from '@pkg/main/cloud/remoteChat/ipc';
import { macLinkServiceProvider } from '@pkg/main/macLink/link/MacLinkServiceProvider';
import type { AgentContainerPruneScheduler } from '@pkg/main/agentContainerPrune/AgentContainerPruneScheduler';
import type { AgentDependencyIdleReclaimScheduler } from '@pkg/main/agentContainerLifecycle/AgentDependencyIdleReclaimScheduler';
import Logging from '@pkg/utils/logging';

import type { LifecycleRegistrationProvider } from './LifecycleRegistrationProvider';

const console = Logging.sulla;

/** Application services that depend on the database layer, plus the tool tunnels and accounts. */
export class ApplicationServiceRegistrations implements LifecycleRegistrationProvider {
  readonly name = 'application';
  private agentContainerPruneScheduler?: AgentContainerPruneScheduler;
  private agentDependencyReclaimScheduler?: AgentDependencyIdleReclaimScheduler;

  register(lifecycle: ServiceLifecycleManager): void {
    // ── Application services (depend on database-manager) ──────────────────

    lifecycle.registerOnce('scheduler', ['database-manager'],
      async() => {
        await getSchedulerService().initialize();
        console.log('[Background] SchedulerService initialized');
      },
      async() => {
        getSchedulerService().destroy();
        console.log('[Background] SchedulerService destroyed');
      },
    );

    lifecycle.registerOnce('heartbeat', ['database-manager', 'redis'],
      async() => {
        await getHeartbeatService().initialize();
        console.log('[Background] HeartbeatService initialized');
      },
      async() => {
        getHeartbeatService().destroy();
        console.log('[Background] HeartbeatService destroyed');
      },
    );

    lifecycle.registerOnce('sulla-files-maintenance', ['database-manager'],
      async() => {
        const { getSullaFilesMaintenanceService } = await import('@pkg/agent/services/SullaFilesMaintenanceService');
        getSullaFilesMaintenanceService().initialize();
        console.log('[Background] Sulla Files maintenance initialized');
      },
      async() => {
        const { getSullaFilesMaintenanceService } = await import('@pkg/agent/services/SullaFilesMaintenanceService');
        getSullaFilesMaintenanceService().shutdown();
      },
    );

    lifecycle.registerOnce('database-retention', ['database-manager'],
      async() => {
        const { databaseRetentionService } = await import('@pkg/agent/services/DatabaseRetentionService');
        databaseRetentionService.initialize();
        console.log('[Background] Database retention initialized');
      },
      async() => {
        const { databaseRetentionService } = await import('@pkg/agent/services/DatabaseRetentionService');
        databaseRetentionService.shutdown();
      },
    );

    // Agent container lifecycle (container-shrink epic): the launcher's launch/close
    // path shares the prune pass's per-hash removal gate, and runs the deps
    // before-stop hook (C1/C2). Bound before the pruner and idle reclaim start so
    // every pass and launch see one gate.
    lifecycle.registerOnce('agent-workspace-lifecycle-bindings', ['database-manager'],
      async() => {
        const [{ agentContainerWakeBindings }, { AgentWorkspaceRemovalGateRegistry }, { AgentDependencyReclaimRegistry }] = await Promise.all([
          import('@pkg/agent/services/AgentContainerWakeBindings'),
          import('@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate'),
          import('@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory'),
        ]);
        agentContainerWakeBindings.useRemovalGate(AgentWorkspaceRemovalGateRegistry.shared());
        agentContainerWakeBindings.useBeforeStopHook(AgentDependencyReclaimRegistry.beforeStopHook());
        console.log('[Background] Agent workspace lifecycle bindings ready');
      },
      async() => {
        const { agentContainerWakeBindings } = await import('@pkg/agent/services/AgentContainerWakeBindings');
        agentContainerWakeBindings.useBeforeStopHook(undefined);
      },
    );

    lifecycle.registerOnce('agent-container-pruner', ['database-manager', 'agent-workspace-lifecycle-bindings'],
      async() => {
        const { AgentContainerPruneRuntimeFactory } = await import('@pkg/main/agentContainerPrune/AgentContainerPruneRuntimeFactory');
        const scheduler = new AgentContainerPruneRuntimeFactory().createScheduler();
        this.agentContainerPruneScheduler = scheduler;
        scheduler.start();
        console.log('[Background] Agent-container pruner scheduled');
      },
      async() => {
        const scheduler = this.agentContainerPruneScheduler;
        this.agentContainerPruneScheduler = undefined;
        await scheduler?.stop();
        console.log('[Background] Agent-container pruner stopped');
      },
    );

    // C1: delete git-ignored deps/build output from agent containers idle past
    // storage.agentLifecycle.depsIdleMinutes. Own single-flight 5-minute pass,
    // independent of the pruner; reads the lifecycle toggle on every pass.
    lifecycle.registerOnce('agent-dependency-reclaim', ['database-manager', 'agent-workspace-lifecycle-bindings'],
      async() => {
        const { AgentDependencyReclaimRuntimeFactory } = await import('@pkg/main/agentContainerLifecycle/AgentDependencyReclaimRuntimeFactory');
        const { AgentWorkspaceRemovalGateRegistry } = await import('@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate');
        const scheduler = new AgentDependencyReclaimRuntimeFactory().createScheduler(AgentWorkspaceRemovalGateRegistry.shared());
        this.agentDependencyReclaimScheduler = scheduler;
        scheduler.start();
        console.log('[Background] Agent dependency reclaim scheduled');
      },
      async() => {
        const scheduler = this.agentDependencyReclaimScheduler;
        this.agentDependencyReclaimScheduler = undefined;
        await scheduler?.stop();
        console.log('[Background] Agent dependency reclaim stopped');
      },
    );

    // Scheduled VM storage maintenance: log caps, image generations, git-cache
    // repack, stale CLI/seed/docs dirs, Docker caches, then fstrim. Independent
    // of the graph/wake path; settings changes reschedule without a restart.
    lifecycle.registerOnce('vm-storage-retention', ['database-manager'],
      async() => {
        const { vmStorageRetentionService } = await import('@pkg/main/vmStorageRetention/VmStorageRetentionService');
        await vmStorageRetentionService.start();
        console.log('[Background] VM storage retention scheduled');
      },
      async() => {
        const { vmStorageRetentionService } = await import('@pkg/main/vmStorageRetention/VmStorageRetentionService');
        await vmStorageRetentionService.stop();
        console.log('[Background] VM storage retention stopped');
      },
    );

    lifecycle.registerOnce('workflow-recovery', ['database-manager'],
      async() => {
        const { workflowRecoveryService } = await import('@pkg/agent/app/Providers/WorkflowRecoveryServiceProvider');
        await workflowRecoveryService.start();
        console.log('[Background] Workflow recovery initialized');
      },
      async() => {
        const { workflowRecoveryService } = await import('@pkg/agent/app/Providers/WorkflowRecoveryServiceProvider');
        await workflowRecoveryService.stop();
      },
    );

    lifecycle.registerOnce('workflow-scheduler', ['database-manager'],
      async() => {
        const { getBackendGraphWebSocketService } = await import('@pkg/agent/services/BackendGraphWebSocketService');
        const graph = getBackendGraphWebSocketService();
        await graph.waitForStartupRecovery();
        await graph.runStartupWorkflowInitialization();
        console.log('[Background] WorkflowSchedulerService initialized');
      },
      async() => { getWorkflowSchedulerService().shutdown() },
    );

    lifecycle.registerOnce('workflow-container-events', ['database-manager', 'redis'],
      async() => {
        await getWorkflowContainerEventBridge().initialize();
        console.log('[Background] Workflow container event bridge initialized');
      },
      async() => { await getWorkflowContainerEventBridge().shutdown() },
    );

    lifecycle.registerOnce('chat-server', ['database-manager'],
      async() => {
        const chatServer = getChatCompletionsServer();

        await chatServer.start();
        console.log('[Background] Chat completions API server started');
      },
      async() => { await getChatCompletionsServer().stop() },
      // stop() sweeps leftover agent containers (bounded at 20s); the default 5s
      // budget reported every quit with containers as a timeout and let the
      // sweep race the VM shutdown.
      { stopTimeoutMs: ChatCompletionsServer.STOP_TIMEOUT_MS },
    );

    // The tunnel authenticates as the vault's principal, so it waits for the
    // unlock and starts the moment it happens instead of on a backoff timer.
    lifecycle.registerOnce('local-tool-tunnel', ['chat-server', 'vault'],
      async() => {
        const { startLocalToolTunnel } = await import('@pkg/main/relayToolTunnel');

        await startLocalToolTunnel();
        console.log('[Background] Local container tool relay connected');
      },
      async() => {
        const { stopLocalToolTunnel } = await import('@pkg/main/relayToolTunnel');

        stopLocalToolTunnel();
      },
      {
        requiresVault: true,
        readiness: () => getSullaFilesWatcher().startupStatus().ready,
        readinessReason: () => {
          const status = getSullaFilesWatcher().startupStatus();

          return status.reason ?? (status.filesUnlocked ? 'Waiting for the FUSE mount token' : 'Files is not unlocked');
        },
      },
    );

    // In-process MCP server that Claude Code (running in the Sulla VM) can call
    // back into. No external deps — pure main-process HTTP server. Must start
    // before any graph execution that invokes Claude Code, which in practice
    // means before the chat server accepts requests.
    lifecycle.registerOnce('mcp-server-host', [],
      async() => {
        // This process runs the agent containers, so it alone keeps the Redis
        // mirror of live capabilities that sulla-tools checks on every call.
        launcherCapabilityLiveSet.ownMirror();
        await getMCPServerHost().start();
        console.log('[Background] MCP server host started');
      },
      async() => { await getMCPServerHost().stop() },
    );

    lifecycle.registerOnce('headless-browser-reaper', [],
      async() => {
        headlessBrowserReaper.start();
        console.log('[Background] Headless browser reaper started');
      },
      async() => { headlessBrowserReaper.stop() },
    );

    lifecycle.registerOnce('accounts', [],
      async() => {
        const { getSullaAccountsClient, waitForSullaAccountsService } = await import('@pkg/main/sullaAccountsClient');
        const { isSullaOptionalServicePlanned } = await import('@pkg/backend/sullaRuntime/state');

        // Nothing waits on accounts, so it starts alongside everything else.
        // When boot could not set it up this session, say so instead of waiting.
        if (isSullaOptionalServicePlanned('sulla_accounts') === false) {
          throw new Error('Local accounts are not running this session');
        }
        // Boot starts the accounts container after Desktop is usable; wait for it
        // instead of failing and backing off.
        await waitForSullaAccountsService();
        await getSullaAccountsClient().initialize();
        console.log('[Background] Local Accounts broker session initialized');
      },
      async() => {
        const { getSullaAccountsClient } = await import('@pkg/main/sullaAccountsClient');
        getSullaAccountsClient().shutdown();
      },
    );

    lifecycle.registerOnce('remote-web', ['database-manager'],
      async() => {
        const { remoteAccessProvider } = await import('@pkg/main/remoteWeb/RemoteAccessServiceProvider');
        await remoteAccessProvider.getCoordinator().initialize();
        console.log('[Background] Tailscale Remote Access service initialized');
      },
      async() => {
        const { remoteAccessProvider } = await import('@pkg/main/remoteWeb/RemoteAccessServiceProvider');
        await remoteAccessProvider.getCoordinator().shutdown();
      },
    );

    lifecycle.registerOnce('mac-link-chat-host', ['remote-web'],
      async() => {
        // Start the real link (direct + Cloud fallback) before the chat host so
        // the iMac hosts chats even when no renderer ever opens the capsule.
        try {
          // Static import is required by the packaged main-process webpack bundle.
          // This edge guarantees the chat handler is registered before renderer IPC.
          const link = await macLinkServiceProvider.configureFromInstalledServices();
          if (!link) {
            console.warn('[Background] MacLink not started: pairing services are not installed; Cloud chat remains available');
            return;
          }
          startRemoteChatMacLinkHost();
          console.log('[Background] MacLink and chat host initialized');
        } catch (error) {
          // Preserve the actual failure for diagnostics while legacy Cloud chat remains available.
          console.error('[Background] MacLink failed to start; Cloud chat remains available', error);
        }
      },
      async() => {
        stopRemoteChatMacLinkHost();
        await macLinkServiceProvider.stop();
      },
    );
  }
}
