// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Sulla-specific IPC event handlers for the Agent UI.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Electron from 'electron';

import { initAgentsIpc } from './agentsIpc';
import { initClaudeCodeTestEvents } from './claudeCodeTest';
import { initClaudeOAuthEvents } from './claudeOAuth';
import { initCloudConnectionEvents } from './cloud/cloudLifecycle';
import { initDevicesPanelEvents } from './cloud/devices/devicesPanelIpc';
import { initIntegrationOAuthEvents } from './integrationOAuth';
import { initDesktopRelayEvents } from './desktopRelay';
import { initSullaCloudAuthEvents } from './sullaCloudAuth';
import { initSullaFilesIpc } from './sullaFilesIpc';
import { initConversationHistoryIpc } from './conversationHistoryIpc';
import { initSullaApprovalEvents } from './sullaApprovalEvents';
import { initSullaFunctionEvents } from './sullaFunctionEvents';
import { initSullaLibraryDraftEvents } from './sullaLibraryDraftEvents';
import { initSullaLibraryEvents } from './sullaLibraryEvents';
import { initSullaMarketplaceEvents } from './sullaMarketplaceEvents';
import { initSullaRoutineExportEvents } from './sullaRoutineExportEvents';
import { initSullaRoutineImportEvents } from './sullaRoutineImportEvents';
import { initSullaRoutineTemplateEvents } from './sullaRoutineTemplateEvents';
import { initSullaWorkflowEvents } from './sullaWorkflowEvents';
import { initSullaRecipeDockerEvents } from './sullaRecipeDockerEvents';
import { initRecipeRailApps } from './marketplace/recipeRailApps';
import { MainIpcControllersProvider } from './ipc/MainIpcControllersProvider';
import { initDebugErrorReporting } from './DebugErrorService';
import { initThreadShelfIpc } from './threadShelf';
import { initRemoteChatViewerIpc } from './cloud/remoteChat/ipc';
import { macPairingProvider } from './macLink/pairing/MacPairingServiceProvider';
import { networkTrustProvider } from './macLink/network/NetworkTrustServiceProvider';

import { getDatabaseReadGuard } from '@pkg/main/DatabaseReadGuard';
import { getIpcMainProxy } from '@pkg/main/ipcMain';
import { PRIMARY_COLOR_SETTING_KEY, sanitizePrimaryColor } from '@pkg/config/primaryColor';
import Logging from '@pkg/utils/logging';
import { HumanSendWaitRecorder, type HumanSendDispatch, type HumanSendPath, type HumanSendRoute } from '@pkg/shared/HumanSend';
import { resolveSullaHomeDir } from '@pkg/agent/utils/sullaPaths';
import { getConversationLogger } from '@pkg/agent/services/ConversationLogger';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';
import { SULLA_DESKTOP_CHANNEL_ID } from '@pkg/agent/services/ChatAgentRouting';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { ChatStallTraceIpcService } from './ChatStallTraceIpcService';
import { InternalRendererBroadcaster } from './InternalRendererBroadcaster';
import { RecoveryTaskIdSequence } from './RecoveryTaskIdSequence';

const console = Logging.background;
const ipcMainProxy = getIpcMainProxy(console);

/** Resolve the absolute sulla home directory (delegates to canonical resolver) */
function getSullaHomeDir(): string {
  return resolveSullaHomeDir();
}

/** Ensure a path is inside the sulla home directory (write sandbox guard) */
function assertInsideSullaHome(targetPath: string): string {
  const root     = getSullaHomeDir();
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(root + path.sep) && resolved !== root) {
    throw new Error(`Path is outside sulla home: ${ resolved }`);
  }
  return resolved;
}

/** Ensure a path is inside the user's home directory (read sandbox guard — allows browsing outside sulla home) */
function assertInsideUserHome(targetPath: string): string {
  const home     = os.homedir();
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(home + path.sep) && resolved !== home) {
    throw new Error(`Path is outside user home: ${ resolved }`);
  }
  return resolved;
}

/**
 * Initialize Sulla-specific IPC handlers.
 */
export function initSullaEvents(): void {
  const ipcControllers = new MainIpcControllersProvider();
  const humanSendWaitRecorder = new HumanSendWaitRecorder(line => Logging.perf.log(line));
  initDebugErrorReporting();
  ipcControllers.messageBus.register();
  ipcControllers.extensionUi.register();
  ipcControllers.integrationGrant.register();
  ipcControllers.supportSession.register();
  ipcControllers.agentTabContract.register();
  ipcControllers.tabs.register();
  initAgentsIpc();
  ipcControllers.modelRouting.register();
  ipcControllers.modelDefaults.register();
  ipcControllers.orgConversations.register();
  ipcControllers.conversationDiscovery.register();
  ipcControllers.conversationPresence.register();
  ipcControllers.conversationAgentDms.register();
  initConversationHistoryIpc();
  initThreadShelfIpc();
  initRemoteChatViewerIpc();
  ipcControllers.bookmarks.register();
  ipcControllers.dashboardPromptBridge.register();
  ipcControllers.chatMessages.register();
  ipcControllers.conversationMessages.register();
  ipcControllers.chatArtifacts.register();
  ipcControllers.chatHeartbeat.register();
  ipcControllers.heartbeatAdmin.register();
  ipcControllers.remoteAccess.register();
  networkTrustProvider.register();
  macPairingProvider.register();
  initClaudeOAuthEvents();
  initIntegrationOAuthEvents();
  initClaudeCodeTestEvents();
  initDesktopRelayEvents();
  initCloudConnectionEvents();
  initDevicesPanelEvents();
  initSullaCloudAuthEvents();
  initSullaFilesIpc();

  // ─────────────────────────────────────────────────────────────
  // DB-gated boot task: gateway lobby
  // ─────────────────────────────────────────────────────────────

  // Postgres runs inside the Sulla VM and can take a minute+ to come up on a
  // cold boot. This task used to make one unretried initialize() call, die with
  // ECONNREFUSED the host database port, and stay dead until the next app restart.
  // Wait behind the shared unbounded DB boot gate, then run once: a
  // finite deadline here turned a slow cold start into a session-long
  // recovery outage (2026-08-31 boot).
  (async() => {
    const { awaitDatabaseReady } = await import('@pkg/main/dbBootGate');

    await awaitDatabaseReady();

    // Auto-connect gateway lobby listener. All decision-making lives in
    // GatewayConnectionController.
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');

      await getGatewayConnectionController().initialize();
    } catch (err) {
      console.warn('[Sulla] Gateway lobby auto-connect failed:', err);
    }
  })();

  // ─────────────────────────────────────────────────────────────
  // Settings handlers
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('sulla-settings-get', async(_event: unknown, property: string, defaultValue: any = null) => {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    const value = await SullaSettingsModel.get(property, defaultValue);

    return property === PRIMARY_COLOR_SETTING_KEY
      ? sanitizePrimaryColor(value) ?? sanitizePrimaryColor(defaultValue)
      : value;
  });

  ipcMainProxy.handle('sulla-settings-set', async(_event: unknown, property: string, value: any, cast?: string) => {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    const primaryColor = property === PRIMARY_COLOR_SETTING_KEY ? sanitizePrimaryColor(value) : null;
    if (property === PRIMARY_COLOR_SETTING_KEY && !primaryColor) return;

    await SullaSettingsModel.set(property, property === PRIMARY_COLOR_SETTING_KEY ? primaryColor : value, property === PRIMARY_COLOR_SETTING_KEY ? 'string' : cast);

    // Broadcast theme changes to all browser tab WebContentsViews so
    // file:// pages can update their light/dark class via the preload bridge.
    if (property === 'theme') {
      const { webContents } = await import('electron');
      for (const wc of webContents.getAllWebContents()) {
        try { wc.send('sulla:theme-changed', value); } catch { /* disposed */ }
      }
    }
    if (property === PRIMARY_COLOR_SETTING_KEY) {
      const { webContents } = await import('electron');
      for (const wc of webContents.getAllWebContents()) {
        try { wc.send('sulla:primary-color-changed', primaryColor); } catch { /* disposed */ }
      }
    }
  });

  ipcMainProxy.handle('sulla-settings-delete', async(_event: unknown, property: string) => {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');

    await SullaSettingsModel.delete(property);
    if (property === PRIMARY_COLOR_SETTING_KEY) {
      const { webContents } = await import('electron');
      for (const wc of webContents.getAllWebContents()) {
        try { wc.send('sulla:primary-color-changed', null); } catch { /* disposed */ }
      }
    }
  });

  // ─────────────────────────────────────────────────────────────
  // System Prompt sections — DB-backed editable core of the agent
  // system prompt (see SystemPromptSectionModel / migration 0048).
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('system-prompt:list', async() => {
    const { SystemPromptSectionModel } = await import('@pkg/agent/database/models/SystemPromptSectionModel');

    return SystemPromptSectionModel.list();
  });

  ipcMainProxy.handle('system-prompt:update', async(_event: unknown, id: string, changes: any) => {
    const { SystemPromptSectionModel } = await import('@pkg/agent/database/models/SystemPromptSectionModel');

    return SystemPromptSectionModel.update(id, changes);
  });

  ipcMainProxy.handle('system-prompt:reset', async(_event: unknown, id: string) => {
    const { SystemPromptSectionModel } = await import('@pkg/agent/database/models/SystemPromptSectionModel');

    return SystemPromptSectionModel.resetToDefault(id);
  });

  ipcMainProxy.handle('system-prompt:add', async(_event: unknown, input: any) => {
    const { SystemPromptSectionModel } = await import('@pkg/agent/database/models/SystemPromptSectionModel');

    return SystemPromptSectionModel.addCustom(input);
  });

  ipcMainProxy.handle('system-prompt:remove', async(_event: unknown, id: string) => {
    const { SystemPromptSectionModel } = await import('@pkg/agent/database/models/SystemPromptSectionModel');

    return SystemPromptSectionModel.remove(id);
  });

  // Read-only preview of the runtime-generated tail for a generated section
  // (currently just `environment` → live installed-extensions block).
  ipcMainProxy.handle('system-prompt:preview-generated', async(_event: unknown, id: string) => {
    if (id !== 'environment') return '';
    try {
      const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
      // installed_extensions is assembled and cached as a setting the prompt
      // builder consumes; surface it verbatim so the human sees what ships.
      return await SullaSettingsModel.get('installedExtensionsBlock', '') || '';
    } catch (err) {
      console.warn('[system-prompt:preview-generated] failed:', err);
      return '';
    }
  });

  // ─────────────────────────────────────────────────────────────
  // System Prompt EDITS — staged, human-approved proposals. Agents
  // propose; the human approves/edits/denies here (see migration 0049).
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('system-prompt-edits:list-pending', async() => {
    const { SystemPromptSectionEditModel } = await import('@pkg/agent/database/models/SystemPromptSectionEditModel');

    return SystemPromptSectionEditModel.listPending();
  });

  ipcMainProxy.handle('system-prompt-edits:propose', async(_event: unknown, input: any) => {
    const { SystemPromptSectionEditModel } = await import('@pkg/agent/database/models/SystemPromptSectionEditModel');

    return SystemPromptSectionEditModel.propose(input);
  });

  ipcMainProxy.handle('system-prompt-edits:approve', async(_event: unknown, id: string, finalContent?: string) => {
    const { SystemPromptSectionEditModel } = await import('@pkg/agent/database/models/SystemPromptSectionEditModel');

    return SystemPromptSectionEditModel.approve(id, { finalContent, reviewed_by: 'human' });
  });

  ipcMainProxy.handle('system-prompt-edits:deny', async(_event: unknown, id: string) => {
    const { SystemPromptSectionEditModel } = await import('@pkg/agent/database/models/SystemPromptSectionEditModel');

    return SystemPromptSectionEditModel.deny(id, { reviewed_by: 'human' });
  });

  // ─────────────────────────────────────────────────────────────
  // Labs — experimental feature launchers
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('open-capture-studio', async() => {
    const { openCaptureStudio } = await import('@pkg/window');
    openCaptureStudio();
  });

  // ─────────────────────────────────────────────────────────────
  // System resources
  // ─────────────────────────────────────────────────────────────

  /**
   * Return system resource info for the renderer's fitness indicators.
   */
  ipcMainProxy.handle('system-resources', async() => {
    const os = require('os');
    const totalMemoryGB = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
    const freeMemoryGB = Math.round((os.freemem() / (1024 ** 3)) * 10) / 10;

    let availableDiskGB = 0;

    try {
      const { execSync } = require('child_process');
      const { app } = require('electron');
      const userDataPath = app.getPath('userData');
      const dfOutput = execSync(`df -k "${ userDataPath }"`, { encoding: 'utf-8' });
      const lines = dfOutput.trim().split('\n');

      if (lines.length >= 2) {
        const parts = lines[1].split(/\s+/);
        const availKB = parseInt(parts[3], 10);

        if (!isNaN(availKB)) {
          availableDiskGB = Math.round((availKB / (1024 ** 2)) * 10) / 10;
        }
      }
    } catch {
      // Ignore disk space check failures
    }

    return { totalMemoryGB, availableMemoryGB: freeMemoryGB, availableDiskGB };
  });

  /**
   * Lightweight stats for the editor footer:
   * - availableBytes: free disk space on the userData volume
   */
  ipcMainProxy.handle('editor-footer-stats', async() => {
    let availableBytes = 0;

    try {
      const { statfsSync } = await import('fs');
      const { app } = await import('electron');
      const stats = statfsSync(app.getPath('userData'));

      availableBytes = stats.bavail * stats.bsize;
    } catch {
      availableBytes = 0;
    }

    return { availableBytes };
  });


  ipcMainProxy.handle('agents-list', async() => {
    const { agentDefinitionService } = await import('@pkg/agent/services/AgentDefinitionService');
    return (await getDatabaseReadGuard().run('agents-list', () => agentDefinitionService.list(), [])).filter(agent => agent.enabled && agent.status !== 'archive').map(agent => ({
      id:          agent.slug,
      name:        agent.name,
      description: agent.description,
      type:        String(agent.config.type || 'worker'),
      templateId:  String(agent.config.templateId || 'glass-core'),
      path:        '',
    }));
  });

  ipcMainProxy.handle('tools-list-by-category', async() => {
    // Ensure manifests are registered (side-effect import)
    require('@pkg/agent/tools/manifests');
    const { toolRegistry } = require('@pkg/agent/tools/registry');
    const categories = toolRegistry.getCategoriesWithDescriptions() as { category: string; description: string }[];
    const result: { category: string; description: string; tools: { name: string; description: string; operationTypes: string[] }[] }[] = [];

    for (const cat of categories) {
      const getMetadata = toolRegistry.getCategoryToolMetadata(cat.category);
      const tools: { name: string; description: string }[] = await getMetadata();
      if (tools.length > 0) {
        result.push({
          category:    cat.category,
          description: cat.description,
          tools:       tools.map(t => ({
            name:           t.name,
            description:    t.description,
            operationTypes: toolRegistry.getOperationTypes(t.name) as string[],
          })),
        });
      }
    }

    return result;
  });

  ipcMainProxy.handle('tools-get-schema', async(_event: any, toolName: string) => {
    require('@pkg/agent/tools/manifests');
    const { toolRegistry } = require('@pkg/agent/tools/registry');
    const schemaDef = toolRegistry.getSchemaDef(toolName);

    return schemaDef || null;
  });

  initSullaWorkflowEvents();
  ipcControllers.usage.register();
  initSullaRoutineTemplateEvents();
  initSullaRoutineExportEvents();
  initSullaRoutineImportEvents();
  ipcControllers.sullaBundle.register();
  initSullaMarketplaceEvents();
  initSullaLibraryEvents();
  initSullaLibraryDraftEvents();
  initSullaFunctionEvents();
  initSullaApprovalEvents();
  ipcControllers.sullaPatch.register();
  initSullaRecipeDockerEvents();
  initRecipeRailApps();

  // ── Integration Config API (YAML-defined integrations) ──────────

  /** List available integrations and their endpoints */
  ipcMainProxy.handle('configapi-list-integrations', async() => {
    const { getIntegrationConfigLoader } = await import('@pkg/agent/integrations/configApi');
    const loader = getIntegrationConfigLoader();
    const names = loader.getAvailableIntegrations();

    return names.map((slug) => {
      const integration = loader.getIntegration(slug);
      if (!integration) return null;

      const endpoints = [...integration.endpoints.entries()].map(([name, ep]) => ({
        name,
        path:        ep.endpoint.path,
        method:      ep.endpoint.method,
        description: ep.endpoint.description,
        auth:        ep.endpoint.auth,
        queryParams: ep.query_params
          ? Object.entries(ep.query_params).map(([k, v]) => ({
            key: k, ...v,
          }))
          : [],
      }));

      return {
        slug,
        name:    integration.auth.api.name,
        baseUrl: integration.auth.api.base_url,
        version: integration.auth.api.version,
        endpoints,
      };
    }).filter(Boolean);
  });

  // ─────────────────────────────────────────────────────────────
  // Audio / Transcription handlers
  // ─────────────────────────────────────────────────────────────

  // NOTE: audio-transcribe handler removed — transcription is now handled
  // by the audio-driver's gateway.js service (streams audio directly to
  // the transcription gateway via WebSocket).

  ipcMainProxy.handle('audio-speak', async(_event: unknown, payload: { text: string; voiceId?: string }) => {
    const { getTextToSpeechService } = await import('@pkg/agent/services/TextToSpeechService');
    const service = getTextToSpeechService();
    const result = await service.speak(payload.text, payload.voiceId);

    // Return ArrayBuffer so it can be played in the renderer
    const ab = result.audio.buffer.slice(result.audio.byteOffset, result.audio.byteOffset + result.audio.byteLength);

    return {
      audio:    ab as ArrayBuffer,
      mimeType: result.mimeType,
    };
  });

  // Drop queued on-device synthesis when playback stops (barge-in, stop button).
  ipcMainProxy.handle('audio-speak-cancel', async() => {
    const { cancelKokoro } = await import('@pkg/main/voice/kokoroTts');

    cancelKokoro();
  });

  // ─────────────────────────────────────────────────────────────
  // Kokoro on-device voice — model status / one-time download / warm-up
  // ─────────────────────────────────────────────────────────────

  void import('@pkg/main/voice/kokoroTts').then(({ onKokoroStatus }) => {
    onKokoroStatus((status) => {
      const { BrowserWindow } = require('electron') as typeof import('electron');

      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('voice-kokoro-status-changed', status);
      }
    });
  });

  ipcMainProxy.handle('voice-kokoro-status', async() => {
    const { getKokoroStatus } = await import('@pkg/main/voice/kokoroTts');

    return getKokoroStatus();
  });

  ipcMainProxy.handle('voice-kokoro-download', async() => {
    const { ensureKokoroModel } = await import('@pkg/main/voice/kokoroTts');

    return ensureKokoroModel();
  });

  ipcMainProxy.handle('voice-kokoro-warm', async() => {
    const { warmKokoro } = await import('@pkg/main/voice/kokoroTts');

    warmKokoro();
  });

  ipcMainProxy.handle('voice-kokoro-voices', async() => {
    const { KOKORO_VOICES } = await import('@pkg/main/voice/kokoroTts');

    return KOKORO_VOICES.map(({ key, name, accent, gender }) => ({ key, name, accent, gender }));
  });

  // ─────────────────────────────────────────────────────────────
  // Desktop gateway session lifecycle (secretary mode → GhostAgent)
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('desktop-session-start', async(_event: unknown, payload?: { callerName?: string }) => {
    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const integrationService = getIntegrationService();

      const [urlValue, keyValue] = await Promise.all([
        integrationService.getIntegrationValue('enterprise_gateway', 'gateway_url'),
        integrationService.getIntegrationValue('enterprise_gateway', 'api_key'),
      ]);

      const gatewayUrl = urlValue?.value?.trim();
      const apiKey = keyValue?.value?.trim();
      if (!gatewayUrl || !apiKey) {
        return { sessionId: null, error: 'Gateway not configured' };
      }

      const response = await fetch(`${ gatewayUrl.replace(/\/+$/, '') }/api/desktop/sessions`, {
        method:  'POST',
        headers: {
          'Content-Type':  'application/json',
          Authorization:  `Bearer ${ apiKey }`,
        },
        body: JSON.stringify({ callerName: payload?.callerName || 'Sulla Secretary' }),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        console.error(`[Desktop] Gateway session start failed (${ response.status }): ${ body }`);

        return { sessionId: null, error: `Gateway returned ${ response.status }: ${ body }` };
      }

      const result = await response.json() as { sessionId: string; callId: string };
      console.log(`[Desktop] Gateway session started: ${ result.sessionId }`);

      return result;
    } catch (err: any) {
      console.error('[Desktop] desktop-session-start failed:', err.message);

      return { sessionId: null, error: err.message };
    }
  });

  ipcMainProxy.handle('desktop-session-end', async(_event: unknown, sessionId: string) => {
    if (!sessionId) return { ok: false, error: 'No session ID' };

    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const integrationService = getIntegrationService();

      const [urlValue, keyValue] = await Promise.all([
        integrationService.getIntegrationValue('enterprise_gateway', 'gateway_url'),
        integrationService.getIntegrationValue('enterprise_gateway', 'api_key'),
      ]);

      const gatewayUrl = urlValue?.value?.trim();
      const apiKey = keyValue?.value?.trim();
      if (!gatewayUrl || !apiKey) {
        console.warn(`[Desktop] Cannot end session ${ sessionId } — gateway not configured`);

        return { ok: false, error: 'Gateway not configured' };
      }

      const resp = await fetch(`${ gatewayUrl.replace(/\/+$/, '') }/api/desktop/sessions/${ sessionId }`, {
        method:  'DELETE',
        headers: { Authorization: `Bearer ${ apiKey }` },
      });

      if (!resp.ok) {
        console.warn(`[Desktop] Session DELETE returned ${ resp.status } for ${ sessionId }`);
      }

      console.log(`[Desktop] Gateway session ended: ${ sessionId }`);

      return { ok: true };
    } catch (err: any) {
      console.error(`[Desktop] desktop-session-end failed for ${ sessionId }:`, err.message);

      return { ok: false, error: err.message };
    }
  });

  // ─────────────────────────────────────────────────────────────
  // Gateway Listener — lobby WebSocket + audio streaming
  // ─────────────────────────────────────────────────────────────

  let audioSendErrCount = 0; // rate-limit audio-send error logging

  // ─────────────────────────────────────────────────────────────
  // Gateway — all IPC handlers delegate to GatewayConnectionController
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('gateway-listener-start', async() => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
      await getGatewayConnectionController().startLobby();

      return { ok: true };
    } catch (err: any) {
      console.error('[Sulla] gateway-listener-start failed:', err.message);

      return { ok: false, error: err.message };
    }
  });

  ipcMainProxy.handle('gateway-listener-stop', async() => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
      await getGatewayConnectionController().stopLobby();

      return { ok: true };
    } catch (err: any) {
      console.error('[Sulla] gateway-listener-stop failed:', err.message);

      return { ok: false, error: err.message };
    }
  });

  ipcMainProxy.handle('gateway-listener-status', async() => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');

      return await getGatewayConnectionController().getStatus();
    } catch (err: any) {
      console.error('[Sulla] gateway-listener-status failed:', err.message);

      return { lobbyConnected: false, audioConnected: false, sessionId: null, callId: null, error: err.message, lobbyReconnectAttempts: 0, audioReconnecting: false };
    }
  });

  ipcMainProxy.handle('gateway-audio-start', async(_event: unknown, payload?: { callerName?: string; channels?: Record<string, { label: string; source: string }> }) => {
    const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
    const controller = getGatewayConnectionController();
    controller.resetAudioCount();

    try {
      const options = payload?.channels ? { channels: payload.channels } : undefined;
      const result = await controller.startAudioSession(payload?.callerName, options);

      return { sessionId: result.sessionId, callId: result.callId, error: null };
    } catch (err: any) {
      console.error('[Sulla] Gateway audio start failed:', err.message);

      return { sessionId: null, callId: null, error: err.message };
    }
  });

  ipcMainProxy.handle('gateway-audio-stop', async() => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
      await getGatewayConnectionController().stopAudioSession();

      return { ok: true };
    } catch (err: any) {
      console.error('[Sulla] gateway-audio-stop failed:', err.message);

      return { ok: false, error: err.message };
    }
  });

  ipcMainProxy.handle('gateway-audio-send', async(_event: unknown, payload: { audio: ArrayBuffer; channel?: number }) => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
      await getGatewayConnectionController().sendAudioChunk(payload.audio, payload.channel ?? 0);

      return { ok: true };
    } catch (err: any) {
      // Rate-limit audio send error logging — don't spam on every chunk
      audioSendErrCount++;
      if (audioSendErrCount <= 3 || audioSendErrCount % 100 === 0) {
        console.error(`[Sulla] gateway-audio-send failed (#${ audioSendErrCount }): ${ err.message }`);
      }

      return { ok: false, error: err.message };
    }
  });

  // ─────────────────────────────────────────────────────────────
  // Audio Driver — local transport (speaker audio from audio-driver)
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('audio-driver-connect', async() => {
    try {
      const { getAudioDriverClient } = await import('@pkg/agent/services/AudioDriverClient');
      const client = getAudioDriverClient();

      if (client.connected) {
        return { ok: true, alreadyConnected: true };
      }

      // Wire incoming speaker chunks to the gateway
      client.removeAllListeners('chunk');
      let speakerChunkCount = 0;

      client.on('chunk', async(chunk: { source: string; channel: number; audio: Buffer }) => {
        if (chunk.source === 'speaker') {
          speakerChunkCount++;
          if (speakerChunkCount <= 5 || speakerChunkCount % 100 === 0) {
            console.log(`[Sulla] audio-driver speaker chunk #${ speakerChunkCount } (${ chunk.audio.length } bytes)`);
          }
          try {
            const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');

            await getGatewayConnectionController().sendAudioChunk(chunk.audio, 1);
          } catch {
            // Gateway not active — ignore
          }
        }
      });

      // connect() now auto-starts the daemon if it's not running
      await client.connect();

      return { ok: true };
    } catch (err: any) {
      console.error('[Sulla] audio-driver-connect failed:', err.message);

      return { ok: false, error: err.message };
    }
  });

  ipcMainProxy.handle('audio-driver-disconnect', async() => {
    try {
      const { getAudioDriverClient } = await import('@pkg/agent/services/AudioDriverClient');
      getAudioDriverClient().disconnect();

      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err.message };
    }
  });

  ipcMainProxy.handle('audio-driver-status', async() => {
    try {
      const fs = await import('fs');
      const { getAudioDriverClient } = await import('@pkg/agent/services/AudioDriverClient');
      const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\audio-driver' : '/tmp/audio-driver.sock';
      let installed = false;
      let socketExists = false;

      try {
        fs.accessSync('/usr/local/bin/audio-driver', fs.constants.X_OK);
        installed = true;
      } catch { /* not installed */ }

      try {
        socketExists = fs.statSync(socketPath).isSocket();
      } catch { /* no socket */ }

      return { connected: getAudioDriverClient().connected, installed, socketExists };
    } catch {
      return { connected: false, installed: false, socketExists: false };
    }
  });

  // ─────────────────────────────────────────────────────────────
  // Gateway transcript forwarding — main → renderer
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('gateway-transcript-subscribe', async() => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
      const windowModule = await import('@pkg/window');
      const controller = getGatewayConnectionController();

      await controller.subscribeTranscripts((event) => {
        try {
          console.log(`[Sulla] Sending gateway-transcript IPC: ${ (event as any).event_type }`);
          windowModule.send('gateway-transcript' as any, event);
        } catch (err: any) {
          console.error(`[Sulla] gateway-transcript IPC send failed: ${ err.message }`);
        }
      });

      return { ok: true };
    } catch (err: any) {
      console.error('[Sulla] gateway-transcript-subscribe failed:', err.message);

      return { ok: false, error: err.message };
    }
  });

  ipcMainProxy.handle('gateway-transcript-unsubscribe', async() => {
    try {
      const { getGatewayConnectionController } = await import('@pkg/agent/controllers/GatewayConnectionController');
      getGatewayConnectionController().unsubscribeTranscripts();

      return { ok: true };
    } catch (err: any) {
      console.error('[Sulla] gateway-transcript-unsubscribe failed:', err.message);

      return { ok: false, error: err.message };
    }
  });

  // ─────────────────────────────────────────────────────────────
  // Integration value helpers
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('integration-get-value', async(_event: unknown, integrationId: string, property: string) => {
    const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
    const service = getIntegrationService();
    const value = await service.getIntegrationValue(integrationId, property);

    return value ? { value: value.value } : null;
  });

  ipcMainProxy.handle('integration-accounts', async(_event: unknown, slug: string) => {
    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const svc = getIntegrationService();

      return await svc.getAccounts(slug);
    } catch (err) {
      console.warn('[Sulla] integration-accounts failed:', err);

      return [];
    }
  });

  // ─────────────────────────────────────────────────────────────
  // Voice event logging — persists frontend voice events to the thread's
  // Postgres transcript (and the training export when it is switched on)
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.on('voice-log', (_event: unknown, entry: { type: string; ts: string; threadId: string; channel: string; [key: string]: unknown }) => {
    try {
      const { getConversationLogger } = require('@pkg/agent/services/ConversationLogger');
      const logger = getConversationLogger();
      const { threadId, channel: _channel, ...eventData } = entry;

      logger.log(threadId, {
        ...eventData,
        ts: entry.ts,
      });
    } catch (err) {
      console.error('[Sulla] Voice log write failed:', err);
    }
  });

  // Content-free, grep-able voice lifecycle diagnostics. console output is
  // captured by Desktop's normal background log in ~/Library/Logs/sulla-desktop.
  ipcMainProxy.on('voice-trace', (_event: unknown, entry: Record<string, unknown>) => {
    const allowed = ['turnId', 'stage', 'ts', 'durationMs', 'elapsedMs', 'size', 'state', 'reason', 'error', 'segment', 'speaking'];
    const safe = Object.fromEntries(allowed.filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));

    console.log(`[VoiceTrace] ${ JSON.stringify(safe) }`);
  });

  // ─────────────────────────────────────────────────────────────
  // Integration value change relay — renderer → main process
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.on('integration-value-changed', async(_event: unknown, payload: { integration_id: string; account_id?: string; property: string; action: string }) => {
    console.log(`[Sulla] Integration value ${ payload.action }: ${ payload.integration_id }/${ payload.property }`);

    // Notify main-process IntegrationService subscribers
    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const service = getIntegrationService();
      // Re-read the value from DB so main-process callbacks get the current data
      const value = await service.getIntegrationValue(payload.integration_id, payload.property, payload.account_id);
      if (value) {
        // Fire the main-process onValueChange callbacks
        (service as any).notifyValueChange(value, payload.action);
      }
    } catch (err) {
      console.warn('[Sulla] Integration value relay failed:', err);
    }
  });

  // Renderer send timings contain identifiers and numeric marks only—never message content.
  ipcMainProxy.on('send-hop:log' as any, (_event: unknown, rawPayload: unknown) => {
    const payload = rawPayload as { threadId?: unknown; messageCount?: unknown; route?: unknown; stage?: unknown; marks?: unknown } | undefined;
    if (typeof payload?.threadId !== 'string' || typeof payload.messageCount !== 'number' || !payload.marks || typeof payload.marks !== 'object') return;
    const allowedMarks = ['keydown', 'controllerSend', 'adapterStart', 'connectionStatusResolved', 'userBubblePushed', 'userBubblePainted', 'paintGateTimedOut', 'ipcSendIssued', 'thinkingShown', 'firstTokenPainted'];
    const marks = Object.fromEntries(allowedMarks.filter(key => typeof (payload.marks as any)[key] === 'number').map(key => [key, (payload.marks as any)[key]]));
    const route = payload.route === 'injected' || payload.route === 'queued' || payload.route === 'sent_fresh' ? payload.route as HumanSendPath : undefined;
    const stage = payload.stage === 'ipcSendIssued' ? payload.stage : undefined;
    Logging.perf.info(`[SendHop] ${ JSON.stringify({ threadId: payload.threadId.slice(0, 100), messageCount: Math.max(0, payload.messageCount), ...(route ? { route } : {}), ...(stage ? { stage } : {}), marks }) }`);
  });

  // Only accept structured, content-free enqueue telemetry from renderer sends.
  ipcMainProxy.on('human-send-wait:enqueued' as any, (_event: unknown, rawPayload: unknown) => {
    const payload = rawPayload as { sendId?: unknown; threadId?: unknown; route?: unknown; path?: unknown; enqueuedAtMs?: unknown } | undefined;
    const route = payload?.route;
    if (typeof payload?.sendId !== 'string' || typeof payload.threadId !== 'string'
        || (route !== 'steer' && route !== 'new_turn' && route !== 'idle')
        || typeof payload.enqueuedAtMs !== 'number' || !Number.isFinite(payload.enqueuedAtMs)) return;
    humanSendWaitRecorder.enqueued({
      sendId: payload.sendId,
      route: route as HumanSendRoute,
      ...(payload.path === 'injected' || payload.path === 'queued' || payload.path === 'sent_fresh' ? { path: payload.path as HumanSendPath } : {}),
      enqueuedAtMs: payload.enqueuedAtMs,
    } satisfies HumanSendDispatch, payload.threadId);
  });

  console.log('[Sulla] IPC event handlers initialized');

  // ─────────────────────────────────────────────────────────────
  // System sleep / wake
  // ─────────────────────────────────────────────────────────────

  const { powerMonitor, app } = require('electron') as typeof import('electron');
  const resetFilesConnections = ():void => {
    try {
      const { resetFilesPinnedSessionConnections } = require('@pkg/main/sullaFilesTls');
      void resetFilesPinnedSessionConnections().catch((err:unknown) => {
        console.warn('[Power] Failed to reset local Files connections:', err);
      });
    } catch (err) {
      console.warn('[Power] Failed to reset local Files connections:', err);
    }
  };
  app.once('will-quit', () => {
    const { releaseAllSleepPrevention } = require('@pkg/main/SleepPreventionService');
    releaseAllSleepPrevention();
  });

  powerMonitor.on('suspend', () => {
    console.log('[Power] System suspending');

    // Stamp HeartbeatService so resume can measure sleep and abort a
    // mid-tick run whose LLM sockets died while the Mac was down.
    try {
      const { getHeartbeatService } = require('@pkg/agent/services/HeartbeatService');
      getHeartbeatService().handleSuspend();
    } catch (err) {
      console.warn('[Power] Failed to suspend heartbeat scheduler:', err);
    }
    try {
      const { getBackendGraphWebSocketService } = require('@pkg/agent/services/BackendGraphWebSocketService');
      getBackendGraphWebSocketService().handleSuspend();
    } catch (err) {
      console.warn('[Power] Failed to suspend chat runs:', err);
    }

    // Close the mobile-relay socket cleanly so the relay DO drops this peer
    // now — mobile then sees the desktop offline immediately instead of
    // after the server-side stale timeout.
    try {
      const { getDesktopRelayClient } = require('@pkg/main/desktopRelay');
      getDesktopRelayClient().handleSuspend();
    } catch (err) {
      console.warn('[Power] Failed to suspend desktop relay:', err);
    }
  });

  const resumeBroadcaster = new InternalRendererBroadcaster();
  const unlockTaskIds = new RecoveryTaskIdSequence('unlock');
  const runStagedSystemRecovery = (trigger: 'resume' | 'unlock-screen'): void => {
    if (trigger === 'resume') console.log('[Power] System resumed');
    else console.log('[Power] Screen unlocked; staging wake recovery');

    const filesConnectionReset = { id: 'files:connection-reset', run: () => resetFilesConnections() };
    const devicePresenceHeartbeat = {
      id: 'device-presence:heartbeat',
      run: () => {
        const { DevicesCloudApi } = require('@pkg/main/devicesCloudApi');
        void DevicesCloudApi.heartbeat().catch((err: unknown) => console.warn('[Power] Device presence heartbeat failed:', err));
      },
    };
    const connectivityTasks = [
      filesConnectionReset,
      {
        id: 'desktop-relay:resume',
        run: () => { const { getDesktopRelayClient } = require('@pkg/main/desktopRelay'); getDesktopRelayClient().handleResume(); },
      },
      {
        id: 'secure-channel:resume',
        run: () => { const { handleSystemResume } = require('@pkg/main/cloud/cloudLifecycle'); handleSystemResume(); },
      },
      {
        id: 'remote-support:resume',
        run: () => { const { remoteSupportService } = require('@pkg/main/supportRemote'); remoteSupportService.handleResume(); },
      },
      devicePresenceHeartbeat,
    ];
    // Each unlock gets its own ids, like the resume path's ':wake<n>', so a second
    // unlock is not deduplicated against a stage still holding the first one's.
    const screenUnlockConnectivityTasks = unlockTaskIds.next([filesConnectionReset, devicePresenceHeartbeat]);
    const resumeTasks = [{
      id: 'heartbeat:system-resume',
      priority: -1,
      run: () => {
        const { getHeartbeatService } = require('@pkg/agent/services/HeartbeatService');
        void getHeartbeatService().handleResume().catch((err: unknown) => console.warn('[Power] Failed to resume heartbeat scheduler:', err));
      },
    }];
    const workflowTask = {
      id: 'workflow:missed-schedule-catch-up',
      run: async() => {
        const { getWorkflowSchedulerService } = require('@pkg/agent/services/WorkflowSchedulerService');
        await getWorkflowSchedulerService().resumeCatchUp();
      },
    };

    try {
      const { getBackendGraphWebSocketService } = require('@pkg/agent/services/BackendGraphWebSocketService');
      const graph = getBackendGraphWebSocketService();
      if (trigger === 'unlock-screen') {
        void graph.runConnectivityRecovery(screenUnlockConnectivityTasks).catch((err: unknown) => {
          console.warn('[Power] Screen-unlock connectivity recovery failed:', err);
        });
      } else {
        void graph.handleResume({ connectivityTasks, resumeTasks, workflowTask }).catch((err: unknown) => {
          console.warn('[Power] Staged recovery failed:', err);
        });
      }
    } catch (err) {
      console.warn('[Power] Failed to start staged recovery:', err);
    }

    if (trigger !== 'resume') return;
    // Notify shell windows and every isolated chat tab host. In process-per-tab
    // mode a chat's AgentStateClient lives in its tab host, and this event is
    // what marks its wake baseline before sleep-time snapshots apply.
    resumeBroadcaster.send('system-resumed');
  };

  // Unlock can restore a network path without a full system resume. It only
  // resets connectivity; reinitializing the graph is reserved for suspend/wake.
  powerMonitor.on('unlock-screen', () => runStagedSystemRecovery('unlock-screen'));
  powerMonitor.on('resume', () => runStagedSystemRecovery('resume'));

  // Agent container liveness recovers on these real events, never on a timer:
  // resume, unlock and VM-ready restart and reconcile the docker-events stream;
  // will-quit stops its long-lived child so it never outlives Electron.
  try {
    const { sharedAgentContainerEvents } = require('@pkg/agent/services/AgentContainerLauncher');
    const { AgentContainerEventStreamWakeBinding } = require('@pkg/agent/services/AgentContainerEventStream');
    const { default: mainEvents } = require('@pkg/main/mainEvents');
    new AgentContainerEventStreamWakeBinding(sharedAgentContainerEvents).attach({ power: powerMonitor, runtime: mainEvents, app });
  } catch (err) {
    console.warn('[Power] Failed to bind agent container event stream to wake events:', err);
  }

  // Gateway lobby auto-connect moved into the DB-gated boot block above —
  // its single unretried dbManager.initialize() died with ECONNREFUSED on
  // cold boots while the VM's Postgres was still starting.

  // ─────────────────────────────────────────────────────────────
  // Filesystem handlers (chat file explorer rail)
  // ─────────────────────────────────────────────────────────────

  ipcMainProxy.handle('filesystem-get-root', async() => {
    const root = getSullaHomeDir();
    fs.mkdirSync(root, { recursive: true });
    return root;
  });

  ipcMainProxy.handle('filesystem-read-dir', async(_event: unknown, dirPath: string) => {
    const resolved = assertInsideUserHome(dirPath);
    const entries  = fs.readdirSync(resolved, { withFileTypes: true });
    return entries
      .map((e) => {
        const fullPath = path.join(resolved, e.name);
        const isDir    = e.isDirectory();
        let size = 0;
        try { if (!isDir) size = fs.statSync(fullPath).size; } catch { /* ignore */ }
        return { name: e.name, path: fullPath, isDir, size, ext: isDir ? '' : path.extname(e.name).toLowerCase() };
      })
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  });

  // This IPC carries identifiers. Do not put it through ipcMainProxy, which logs
  // raw arguments before a listener can project and validate them.
  const chatStallTraceIpc = new ChatStallTraceIpcService({
    localChatChannelId: SULLA_DESKTOP_CHANNEL_ID,
    isTrustedChatSender: event => {
      const sender = event.sender as Electron.WebContents | undefined;
      const frame = event.senderFrame as Electron.WebFrameMain | undefined;
      if (!sender || !frame || sender.mainFrame !== frame || !agentWindowFromSender(sender)) return false;
      try {
        const url = new URL(frame.url);
        return url.protocol === 'app:' && url.host === '.' && url.pathname === '/agent.html';
      } catch { return false }
    },
    resolveConversation: async threadId => {
      const row = await ConversationHistoryModel.getById(threadId);
      return row?.type === 'graph' && row.channel_id === SULLA_DESKTOP_CHANNEL_ID && !row.deleted_at
        ? { id: row.id, type: row.type, channelId: row.channel_id }
        : null;
    },
    resolveRunId: (threadId, expectedClientRunId) => {
      const metadata = GraphRegistry.get(threadId)?.state.metadata as any;
      return metadata?.clientRunId === expectedClientRunId
        && typeof metadata?.runId === 'string' && metadata.runId.length <= 512
        ? metadata.runId : undefined;
    },
    record: (input, runId) => getConversationLogger().recordChatStallTrace(input, runId),
  });
  Electron.ipcMain.on('chat-stall-trace:record', (event, rawPayload) => { void chatStallTraceIpc.record(event, rawPayload) });

  ipcMainProxy.handle('filesystem-read-file', async(_event: unknown, filePath: string) => {
    const resolved = assertInsideUserHome(filePath);
    if (!fs.existsSync(resolved)) throw new Error(`File not found: ${ resolved }`);
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) throw new Error('Cannot read a directory as a file');
    if (stat.size > 5 * 1024 * 1024) throw new Error('File too large to open (>5MB)');
    return fs.readFileSync(resolved, 'utf-8');
  });

  ipcMainProxy.handle('filesystem-write-file', async(_event: unknown, filePath: string, content: string) => {
    const resolved = assertInsideUserHome(filePath);
    fs.writeFileSync(resolved, content, 'utf-8');
  });

  ipcMainProxy.handle('filesystem-rename', async(_event: unknown, oldPath: string, newName: string) => {
    const resolved = assertInsideSullaHome(oldPath);
    const newPath  = path.join(path.dirname(resolved), newName);
    assertInsideSullaHome(newPath);
    fs.renameSync(resolved, newPath);
    return newPath;
  });

  ipcMainProxy.handle('filesystem-delete', async(_event: unknown, targetPath: string) => {
    const resolved = assertInsideSullaHome(targetPath);
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  ipcMainProxy.handle('filesystem-create-file', async(_event: unknown, dirPath: string, fileName: string) => {
    const dir      = assertInsideSullaHome(dirPath);
    const filePath = path.join(dir, fileName);
    assertInsideSullaHome(filePath);
    if (fs.existsSync(filePath)) throw new Error(`File already exists: ${ fileName }`);
    fs.writeFileSync(filePath, '', 'utf-8');
    return filePath;
  });

  ipcMainProxy.handle('filesystem-create-dir', async(_event: unknown, dirPath: string, dirName: string) => {
    const dir    = assertInsideSullaHome(dirPath);
    const newDir = path.join(dir, dirName);
    assertInsideSullaHome(newDir);
    if (fs.existsSync(newDir)) throw new Error(`Directory already exists: ${ dirName }`);
    fs.mkdirSync(newDir, { recursive: true });
    return newDir;
  });

  ipcMainProxy.handle('filesystem-copy', async(_event: unknown, srcPath: string, destDir: string) => {
    const resolvedSrc  = assertInsideSullaHome(srcPath);
    const resolvedDest = assertInsideSullaHome(destDir);
    const baseName     = path.basename(resolvedSrc);
    let target = path.join(resolvedDest, baseName);
    assertInsideSullaHome(target);
    if (fs.existsSync(target)) {
      const ext  = path.extname(baseName);
      const stem = baseName.slice(0, baseName.length - ext.length);
      let i = 1;
      while (fs.existsSync(target)) { target = path.join(resolvedDest, `${ stem } (${ i })${ ext }`); i++; }
    }
    fs.cpSync(resolvedSrc, target, { recursive: true });
    return target;
  });

  ipcMainProxy.handle('filesystem-move', async(_event: unknown, srcPath: string, destDir: string) => {
    const resolvedSrc  = assertInsideSullaHome(srcPath);
    const resolvedDest = assertInsideSullaHome(destDir);
    const target       = path.join(resolvedDest, path.basename(resolvedSrc));
    assertInsideSullaHome(target);
    if (resolvedSrc === target) return target;
    if (fs.existsSync(target)) throw new Error(`"${ path.basename(resolvedSrc) }" already exists in destination`);
    fs.renameSync(resolvedSrc, target);
    return target;
  });

  ipcMainProxy.handle('filesystem-reveal', async(_event: unknown, targetPath: string) => {
    const resolved = assertInsideSullaHome(targetPath);
    const { shell } = require('electron');
    shell.showItemInFolder(resolved);
  });

  ipcMainProxy.handle('filesystem-open-external', async(_event: unknown, targetPath: string) => {
    const resolved = assertInsideSullaHome(targetPath);
    const { shell } = require('electron');
    await shell.openPath(resolved);
  });

  ipcMainProxy.handle('filesystem-upload', async(_event: unknown, destDir: string, fileName: string, base64Data: string) => {
    const dir = assertInsideSullaHome(destDir);
    let target = path.join(dir, fileName);
    assertInsideSullaHome(target);
    if (fs.existsSync(target)) {
      const ext  = path.extname(fileName);
      const stem = fileName.slice(0, fileName.length - ext.length);
      let i = 1;
      while (fs.existsSync(target)) { target = path.join(dir, `${ stem } (${ i })${ ext }`); i++; }
    }
    fs.writeFileSync(target, Buffer.from(base64Data, 'base64'));
    return target;
  });
}
