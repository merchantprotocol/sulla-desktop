// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, BrowserWindow, dialog, ipcMain, webContents } from 'electron';
import * as fs from 'fs/promises';

import { AgentTabContractIpcController } from '../agentTabContractIpc';
import { BookmarksIpcController } from '../bookmarksIpc';
import { TabsIpcController } from '../browserTabs/tabsIpc';
import { ChatArtifactsIpcController } from '../chatArtifactsIpc';
import { ChatHeartbeatIpcController } from '../chatHeartbeatIpc';
import { HeartbeatAdminIpcController, SchedulerHeartbeatAdminAdapter } from '../heartbeatAdminIpc';
import { ChatWindowHistoryRecorder } from '../ChatWindowHistoryRecorder';
import { ChatMessagesIpcController } from '../chatMessagesIpc';
import { ConversationToolPayloadStore } from '../conversationToolPayloadStore';
import { cloudRequest } from '../cloud/cloudFetch';
import { ConversationDiscoveryIpcController } from '../ConversationDiscoveryIpc';
import { ConversationAgentDmLiveSubscription, ConversationAgentDmsIpcController, ConversationAgentDmViewService } from '../ConversationAgentDmsIpc';
import { ConversationAgentDmsCloudClient } from '../cloud/ConversationAgentDmsCloudClient';
import { ConversationServerPresenceIpcController } from '../ConversationServerPresenceIpc';
import { ConversationMessagesIpcController } from '../conversationMessagesIpc';
import { DashboardPromptBridgeGuard } from '../dashboard/DashboardPromptBridgeGuard';
import { DashboardPromptBridgeIpc } from '../dashboard/DashboardPromptBridgeIpc';
import { ExtensionUiIpcController } from '../extensionUiIpc';
import { IntegrationGrantIpcController, IntegrationGrantPackageStore } from '../integrationGrantIpc';
import { getIpcMainProxy } from '../ipcMain';
import { MessageBusIpcController } from '../messageBusIpc';
import { awaitDatabaseReady } from '../dbBootGate';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { ModelDefaultsIpcController } from '../modelDefaultsIpc';
import { ModelRoutingIpcController } from '../modelRoutingIpc';
import { OrgConversationsIpcController } from '../orgConversationsIpc';
import { RemoteAccessIpcController } from '../remoteWeb/RemoteAccessIpcController';
import { remoteAccessProvider } from '../remoteWeb/RemoteAccessServiceProvider';
import { LazyBundleMarketplace, SullaBundleIpcController } from '../sullaBundleEvents';
import { SullaPatchIpcController } from '../sullaPatchEvents';
import { SupportSessionCloudClient, SupportSessionIpcController } from '../supportSessionIpc';
import { UsageIpcController } from '../usageEvents';

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { getBrowserSession } from '@pkg/main/browserTabs/browserSession';
import { ChatArtifactModel } from '@pkg/agent/database/models/ChatArtifactModel';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { ConversationMessagesModel } from '@pkg/agent/database/models/ConversationMessagesModel';
import { ConversationThreadStore } from '@pkg/agent/database/models/ConversationThreadStore';
import { modelDefaultsState, resetModelDefaults, setModelDefaults } from '@pkg/agent/languagemodels/modelDefaults';
import { initializeMainClaudeModelCatalogBoundary } from '@pkg/agent/languagemodels/claudeModelCatalog';
import { modelRouter, recommendedState } from '@pkg/agent/languagemodels/modelRouter';
import { acknowledgeAgentTabReady, getAgentTabThreadSnapshot } from '@pkg/agent/services/AgentTabOpener';
import { configureChatArtifactBookmarkSync, configureChatArtifactFilesRegistration, getChatArtifactService } from '@pkg/agent/services/ChatArtifactService';
import { chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import { ChatHeartbeatRepository } from '@pkg/agent/app/Repositories/ChatHeartbeatRepository';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import { IpcMessageBus } from '@pkg/agent/services/IpcMessageBus';
import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';
import { getAgentThreadTokenUsageSummary, getTokenInsights, getUsageSummary } from '@pkg/agent/usage/providerUsage';
import { getArtifactBookmarkSync } from '@pkg/main/bookmarks/artifactBookmarkSync';
import { bookmarkService } from '@pkg/main/bookmarks/bookmarkService';
import { getChatArtifactFilesRegistration } from '@pkg/main/chatArtifactFilesRegistration';
import { getDatabaseReadGuard } from '@pkg/main/DatabaseReadGuard';
import { listDockerLinks } from '@pkg/main/dockerLinks';
import Logging from '@pkg/utils/logging';
import { safeSend } from '@pkg/utils/safeSend';
import { ConversationHistoryReader } from '@pkg/agent/services/ConversationHistoryReader';

import type { IpcMainRegistrar, IpcRegistrar } from './IpcController';

/**
 * Composition root for the main-process IPC controllers. Constructing it has
 * no side effects; each controller registers its channels only when its
 * register() is called, so sullaEvents keeps its original registration order.
 * Controllers that used the logged ipcMain proxy before still use it.
 */
export class MainIpcControllersProvider {
  readonly messageBus:           MessageBusIpcController;
  readonly extensionUi:          ExtensionUiIpcController;
  readonly integrationGrant:     IntegrationGrantIpcController;
  readonly supportSession:       SupportSessionIpcController;
  readonly agentTabContract:     AgentTabContractIpcController;
  readonly tabs:                 TabsIpcController;
  readonly modelRouting:         ModelRoutingIpcController;
  readonly modelDefaults:        ModelDefaultsIpcController;
  readonly orgConversations:     OrgConversationsIpcController;
  readonly conversationDiscovery: ConversationDiscoveryIpcController;
  readonly conversationPresence: ConversationServerPresenceIpcController;
  readonly conversationAgentDms: ConversationAgentDmsIpcController;
  readonly bookmarks:            BookmarksIpcController;
  readonly dashboardPromptBridge: DashboardPromptBridgeIpc;
  readonly chatMessages:         ChatMessagesIpcController;
  readonly conversationMessages: ConversationMessagesIpcController;
  readonly chatArtifacts:        ChatArtifactsIpcController;
  readonly chatHeartbeat:        ChatHeartbeatIpcController;
  readonly heartbeatAdmin:       HeartbeatAdminIpcController;
  readonly chatWindowHistory:    ChatWindowHistoryRecorder;
  readonly usage:                UsageIpcController;
  readonly sullaBundle:          SullaBundleIpcController;
  readonly sullaPatch:           SullaPatchIpcController;
  readonly remoteAccess:         RemoteAccessIpcController;

  constructor(raw: IpcMainRegistrar = ipcMain as unknown as IpcMainRegistrar, proxy: IpcRegistrar = getIpcMainProxy(Logging.background) as unknown as IpcRegistrar) {
    initializeMainClaudeModelCatalogBoundary();
    // Warm the shared public metadata cache after settings are ready. This
    // request is anonymous and independent of provider credentials/access.
    void awaitDatabaseReady().then(async() => {
      const { sharedModelCatalog } = await import('@pkg/agent/languagemodels/sharedModelCatalog');
      await sharedModelCatalog.listProviders();
    }).catch(error => Logging.background.warn('[modelCatalog] Shared catalog warm-up failed', error));
    const log = Logging.background;
    const broadcastToWindows = (channel: string, payload: unknown) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, payload);
    };

    this.chatWindowHistory = new ChatWindowHistoryRecorder(ConversationThreadStore, () => new BackendMessageProjector(), {
      debug: (message, details) => log.log(message, details),
      warn:  (message, details) => log.warn(message, details),
    });
    chatHeartbeatProvider.scheduler().setBeatRecorder(beat => this.chatWindowHistory.recordHeartbeat(beat));
    this.messageBus = new MessageBusIpcController(raw, {
      bus:            () => IpcMessageBus.getInstance(),
      allWebContents: () => webContents.getAllWebContents(),
      send:           (wc, channel, ...args) => safeSend(wc, channel, ...args),
      recordOutbound: (channel, message) => this.chatWindowHistory.recordOutbound(channel, message),
      log:            (message, ...rest) => log.log(message, ...rest),
    });
    this.extensionUi = new ExtensionUiIpcController(raw, {
      readGuard:   { run: (label, read, fallback) => getDatabaseReadGuard().run(label, read, fallback) },
      onHookAudit: listener => import('@pkg/agent/extensions/HookRegistry').then(({ onExtensionHookAudit }) => onExtensionHookAudit(listener as any)),
      broadcast:   broadcastToWindows,
    });
    this.integrationGrant = new IntegrationGrantIpcController(raw, new IntegrationGrantPackageStore());
    this.supportSession = new SupportSessionIpcController(proxy, new SupportSessionCloudClient((method, path, init) => cloudRequest(method, path, init)), (message, details) => log.error(message, details));
    this.agentTabContract = new AgentTabContractIpcController(raw, { acknowledgeReady: acknowledgeAgentTabReady, snapshot: getAgentTabThreadSnapshot });
    this.tabs = new TabsIpcController(raw, tabRegistry as any, {
      allWebContents: () => webContents.getAllWebContents(),
      browserSession: () => getBrowserSession(),
      send:           (wc, channel, payload) => safeSend(wc, channel, payload),
    });
    this.modelRouting = new ModelRoutingIpcController(raw, {
      router:                   modelRouter as any,
      whenReady:                awaitDatabaseReady,
      recommendedState,
      listAgents:               async() => (await import('@pkg/agent/database/models/AgentDefinitionModel')).AgentDefinitionModel.list() as any,
      onIntegrationValueChange: listener => getIntegrationService().onValueChange(listener as any),
      broadcast:                broadcastToWindows,
      onWorkerBindingChanged:   async slug => {
        const [{ getSullaFilesWatcher }, { UseCasePackageIdentity }] = await Promise.all([
          import('../SullaFilesWatcherProvider'), import('../UseCasePackageActivationRetrier'),
        ]);
        await getSullaFilesWatcher().resyncPublishedUseCases(new UseCasePackageIdentity('agents', slug));
      },
      confirmCliUpdate:         async(provider, version) => {
        const options = {
          type: 'question' as const,
          buttons: ['Update', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          title: 'Confirm provider CLI update',
          message: `Update ${ provider } for new workers to version ${ version }?`,
          detail: 'The release will be installed into a versioned read-only worker path. Existing running and parked jobs keep the CLI selection saved when they were created.',
        };
        const focused = BrowserWindow.getFocusedWindow();
        const result = focused ? await dialog.showMessageBox(focused, options) : await dialog.showMessageBox(options);
        return result.response === 0;
      },
    });
    this.modelDefaults = new ModelDefaultsIpcController(raw, { state: modelDefaultsState, set: setModelDefaults as any, reset: resetModelDefaults, broadcast: broadcastToWindows, whenReady: awaitDatabaseReady });
    this.orgConversations = new OrgConversationsIpcController(raw, () => {
      const { getBackendGraphWebSocketService } = require('@pkg/agent/services/BackendGraphWebSocketService');
      return getBackendGraphWebSocketService();
    });
    this.conversationDiscovery = new ConversationDiscoveryIpcController(raw);
    this.conversationPresence = new ConversationServerPresenceIpcController(raw);
    const agentDmLive = new ConversationAgentDmLiveSubscription();
    this.conversationAgentDms = new ConversationAgentDmsIpcController(raw, new ConversationAgentDmViewService(new ConversationAgentDmsCloudClient()), listener => agentDmLive.subscribe(listener), broadcastToWindows);
    this.bookmarks = new BookmarksIpcController(proxy, {
      bookmarks:             bookmarkService as any,
      configureArtifactSync: () => configureChatArtifactBookmarkSync(getArtifactBookmarkSync()),
      listDockerLinks,
      isAppWindow:           sender => !!agentWindowFromSender(sender) || !!BrowserWindow.fromWebContents(sender),
    });
    const dashboardPromptBridgeGuard = new DashboardPromptBridgeGuard();
    this.dashboardPromptBridge = new DashboardPromptBridgeIpc(raw, dashboardPromptBridgeGuard, {
      isAppWindow:        sender => !!agentWindowFromSender(sender),
      resolveOwnerWindow: sender => agentWindowFromSender(sender),
      attachWebContents:  attach => {
        for (const wc of webContents.getAllWebContents()) attach(wc);
        app.on('web-contents-created', (_event, contents) => attach(contents));
      },
      warn:               message => log.warn(message),
    });
    this.chatMessages = new ChatMessagesIpcController(raw, ConversationThreadStore as any, log, new ConversationToolPayloadStore(new ConversationHistoryReader()));
    this.conversationMessages = new ConversationMessagesIpcController(raw, ConversationMessagesModel, log);
    this.chatArtifacts = new ChatArtifactsIpcController(raw, {
      service: () => {
        configureChatArtifactFilesRegistration(getChatArtifactFilesRegistration());

        return getChatArtifactService();
      },
      readGuard:          { run: (label, read, fallback) => getDatabaseReadGuard().run(label, read, fallback) },
      getArtifactById:    id => ChatArtifactModel.getById(id) as any,
      getHistoryByThread: threadId => ConversationHistoryModel.getByThread(threadId) as any,
    });
    this.chatHeartbeat = new ChatHeartbeatIpcController(raw, () => chatHeartbeatProvider.scheduler(),
      async(threadId, channel) => ({ ...await chatHeartbeatProvider.route(threadId, channel), minimumMinutes: 0.1 }));
    // TEMPORARY: switch to the ChatHeartbeatAdminService accessor once hb/contract-core lands.
    const heartbeatAdminAdapter = new SchedulerHeartbeatAdminAdapter({
      records:   new ChatHeartbeatRepository(postgresClient),
      configure: (threadId, config, route) => chatHeartbeatProvider.scheduler().configure(threadId, config, route),
      route:     (threadId, channel) => chatHeartbeatProvider.route(threadId, channel),
      taskLabel: async(jobId, taskIndex) => {
        const task = (await (await import('@pkg/agent/tools/agents/jobRegistry')).getJob(jobId))?.tasks[taskIndex];
        return task ? { label: task.label, agentId: task.agentId } : null;
      },
      now: Date.now,
    });
    this.heartbeatAdmin = new HeartbeatAdminIpcController(raw, () => heartbeatAdminAdapter, channel => broadcastToWindows(channel, null));
    this.usage = new UsageIpcController(proxy, {
      summary:            (hours, profileId) => getUsageSummary(hours, profileId),
      insights:           (hours, profileId) => getTokenInsights({ windowHours: hours, profileId }),
      agentThreadSummary: threadId => getAgentThreadTokenUsageSummary(threadId),
      activeContractorId: async() => (await import('../sullaCloudAuth')).getActiveContractorId(),
    });
    this.sullaBundle = new SullaBundleIpcController(proxy, new LazyBundleMarketplace(), log);
    this.sullaPatch = new SullaPatchIpcController(raw, fs, log);
    this.remoteAccess = new RemoteAccessIpcController(raw, {
      coordinator: remoteAccessProvider.getCoordinator(),
      tabs:        remoteAccessProvider.getTabRegistry(),
      broadcast:   broadcastToWindows,
    });
  }
}
