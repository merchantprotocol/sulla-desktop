// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Sulla Cloud lifecycle — one place that decides what runs while the owner
 * is signed in.
 *
 * Signed in ⇒ always connected:
 *   - device registration (with the Ed25519 public key) + 45s heartbeat
 *   - the secure desktop channel (cloud dashboard → this desktop)
 * Plus, only if the owner opted in (Settings → Sulla Cloud):
 *   - conversation sync (SullaSync push/pull)
 *   - vault copy uploads (zero-knowledge)
 *
 * Signed out ⇒ everything stops.
 */

import { app, BrowserWindow, dialog, net, powerMonitor } from 'electron';

import { getDesktopRelayClient } from '../desktopRelay';
import { DevicesCloudApi } from '../devicesCloudApi';
import { DeviceInstallSync } from '../marketplace/cloudInstall/deviceInstallSync';
import { ApprovedClients } from './approvedClients';
import { enableRecommendedCloudPreferences, getCloudPreferences, isCloudKindEnabled, onCloudPreferencesChanged, setCloudPreferences, type CloudDataKind, type CloudPreferences } from './cloudSettings';
import { CloudDataSync, type ProjectionKind } from './cloudDataSync';
import { ByoUsageSync } from './byoUsageSync';
import { VaultSyncV3 } from './vaultSyncV3';
import { VaultDeviceApproval } from './vaultDeviceApproval';
import { FilesSyncV1 } from './filesSyncV1';
import { CloudLiveEvents, conversationServersLiveEventBridge } from './liveEventsClient';
import { MemorySyncV1 } from './memorySyncV1';
import { SyncDriverSupervisor } from './syncDriverSupervisor';
import { NetworkResumeMonitor, type NetworkResumePowerSource, type NetworkStatusSource } from './networkResumeMonitor';
import { CloudResumeSync } from './cloudResumeSync';
import { getDeviceKeyFingerprint } from './deviceKey';
import { DeviceSyncGate } from './device/DeviceSyncGate';
import { SecureDesktopChannel } from './secureChannel';
import { ConversationSyncService } from './conversationSync';
import { ServerFrameRouter } from '@pkg/agent/channels/ServerFrameRouter';
import { SlackCloudClient } from './slack/SlackCloudClient';
import { SlackInboundRuntime } from './slack/SlackInboundRuntime';
import { CloudRuntimeProjectionSync, syncRuntimeProjections } from './runtimeProjection/sync';
import { dispatchCloudAgentCommand } from '@pkg/agent/tools/agents/cloudProjection';
import { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import { ConversationAgentRegistrar } from './ConversationAgentRegistrar';
import { AgentDefinitionRoutableAgentSource, ConversationServerOrgIdSource } from './ConversationAgentRegistrarSources';
import { conversationAgentRegistrarProvider } from './ConversationAgentRegistrarProvider';
import { ConversationServersA2aCloudMessageSource } from './ConversationServersA2aCloudMessageSource';
import { ConversationServersA2aListener, TimeoutConversationServersA2aScheduler } from './ConversationServersA2aListener';
import { ConversationServerA2aCursorRepository, ConversationServerA2aDedupeRepository, ConversationServerA2aSkipLedgerRepository, ConversationServerA2aThreadLedgerRepository } from '@pkg/agent/services/ConversationServerA2aCursorRepository';
import { conversationServerA2aThreadLedgerProvider } from './ConversationServerA2aThreadLedgerProvider';
import { getDesktopDeviceId } from '../deviceIdentity';

import { getIpcMainProxy } from '@pkg/main/ipcMain';
import { openUrlInApp } from '@pkg/window';
import Logging from '@pkg/utils/logging';

const console = Logging.background;

let channel: SecureDesktopChannel | null = null;
let signedIn = false;
let prefsListenerInstalled = false;
const syncDriverSupervisor=new SyncDriverSupervisor();

interface ConversationServersA2aRuntime {
  registrar: ConversationAgentRegistrar;
  listener: ConversationServersA2aListener;
}

let conversationServersA2aRuntime: ConversationServersA2aRuntime | null = null;
let conversationServersA2aRuntimePromise: Promise<ConversationServersA2aRuntime> | null = null;
let conversationServersA2aHooksInstalled = false;

async function createConversationServersA2aRuntime(): Promise<ConversationServersA2aRuntime> {
  if (conversationServersA2aRuntime) return conversationServersA2aRuntime;
  if (conversationServersA2aRuntimePromise) return conversationServersA2aRuntimePromise;
  const creation = buildConversationServersA2aRuntime();
  conversationServersA2aRuntimePromise = creation;
  try { return await creation } finally {
    if (conversationServersA2aRuntimePromise === creation) conversationServersA2aRuntimePromise = null;
  }
}

async function buildConversationServersA2aRuntime(): Promise<ConversationServersA2aRuntime> {
  // Keep the inbox sink behind the same Postgres readiness gate used by core startup.
  const { postgresClient } = await import('@pkg/agent/database/PostgresClient');
  await postgresClient.query('SELECT 1');
  const { agentDefinitionService } = await import('@pkg/agent/services/AgentDefinitionService');
  const { getBackendGraphWebSocketService } = await import('@pkg/agent/services/BackendGraphWebSocketService');

  const cloud = new ConversationServersCloudClient();
  const registrar = new ConversationAgentRegistrar(
    cloud,
    new AgentDefinitionRoutableAgentSource(agentDefinitionService),
    new ConversationServerOrgIdSource(cloud),
    console,
  );

  const threads = new ConversationServerA2aThreadLedgerRepository();
  const backend = getBackendGraphWebSocketService();
  const listener = new ConversationServersA2aListener({
    messageSource: new ConversationServersA2aCloudMessageSource(cloud),
    channelSource: cloud,
    localRegistrations: registrar,
    deviceId: await getDesktopDeviceId(),
    cursors: new ConversationServerA2aCursorRepository(),
    dedupe: new ConversationServerA2aDedupeRepository(),
    threads,
    skips: new ConversationServerA2aSkipLedgerRepository(),
    inboundSink: { receiveRemoteA2a: envelope => backend.receiveRemoteA2a(envelope) },
    skipNoticeSink: { surfaceRemoteA2aSkipNotice: notice => backend.surfaceRemoteA2aSkipNotice(notice) },
    scheduler: new TimeoutConversationServersA2aScheduler(),
  });

  const runtime = { registrar, listener };
  conversationAgentRegistrarProvider.set(registrar);
  conversationServerA2aThreadLedgerProvider.set(threads);
  conversationServersA2aRuntime = runtime;
  if (!conversationServersA2aHooksInstalled) {
    conversationServersA2aHooksInstalled = true;
    conversationServersLiveEventBridge.onChannelChanged(async channelId => {
      if (signedIn && registrar.isReady()) await listener.onChannelChanged(channelId);
    });
    conversationServersLiveEventBridge.onServersChanged(async() => {
      if (signedIn) await syncConversationServersA2a(registrar, listener, 'servers');
    });
    CloudLiveEvents.onConnected(async() => {
      if (signedIn) await syncConversationServersA2a(registrar, listener, 'connected');
    });
    agentDefinitionService.onRoutableAgentsChanged(() => conversationServersLiveEventBridge.notifyServersChanged());
    app.on('before-quit', () => { void stopConversationServersA2a() });
  }
  return runtime;
}

async function syncConversationServersA2a(
  registrar: ConversationAgentRegistrar,
  listener: ConversationServersA2aListener,
  trigger: 'servers' | 'connected' = 'servers',
): Promise<void> {
  if (!signedIn) return;
  try {
    const results = await registrar.syncAll();
    if (!registrar.isReady() || !signedIn) return;
    listener.start();
    const active = results.filter(result => result.status === 'registered' || result.status === 'cached').length;
    console.log(`[CloudLifecycle] A2A registrar ready: ${ active } active org/agent registration(s)`);
    if (trigger === 'connected') await listener.onConnected();
    else await listener.onServersChanged();
    if (trigger === 'connected') console.log('[CloudLifecycle] A2A listener connected; Cloud catch-up completed');
  } catch (error) {
    console.warn('[CloudLifecycle] Cross-Desktop A2A registration/listener sync failed:', error instanceof Error ? error.message : 'unknown error');
  }
}

async function startConversationServersA2a(): Promise<void> {
  const { registrar, listener } = await createConversationServersA2aRuntime();
  await syncConversationServersA2a(registrar, listener);
}

async function stopConversationServersA2a(): Promise<void> {
  if (conversationServersA2aRuntimePromise) await conversationServersA2aRuntimePromise.catch(() => undefined);
  const runtime = conversationServersA2aRuntime;
  if (!runtime) return;
  runtime.listener.stop();
  await runtime.registrar.clear().catch(error => console.warn('[CloudLifecycle] Failed to clear A2A registration state:', error instanceof Error ? error.message : 'unknown error'));
}

function reconcileSyncDrivers():void {
  if(!signedIn)return;
  const device=DevicesCloudApi.getState();
  const registered=device.registered&&!device.revoked;
  getCloudPreferences().then(prefs=>{
    const active=Boolean(registered&&prefs.enabled);
    const vaultHealth=VaultSyncV3.getStatus()[0].health;
    if(vaultHealth)syncDriverSupervisor.reconcile({
      running:vaultHealth.running,startedAt:vaultHealth.startedAt,lastAttemptAt:vaultHealth.lastAttemptAt,scheduledNextAt:vaultHealth.scheduledNextAt,intervalMs:10*60_000,
      restart:()=>VaultSyncV3.restart(),
    },active&&prefs.vault);
    const filesHealth=FilesSyncV1.driverHealth();
    syncDriverSupervisor.reconcile({
      running:filesHealth.running,startedAt:filesHealth.startedAt,lastAttemptAt:filesHealth.lastAttemptAt,scheduledNextAt:filesHealth.scheduledNextAt,intervalMs:15_000,
      restart:()=>FilesSyncV1.restart(),
    },active&&prefs.files);
  }).catch(()=>undefined);
}

function startSyncDriverSupervisor():void {
  syncDriverSupervisor.start(reconcileSyncDrivers);
  reconcileSyncDrivers();
}

function stopSyncDriverSupervisor():void {
  syncDriverSupervisor.stop();
}

// Electron modules are read on first use, not at import, so this file loads before app ready.
const powerEvents: NetworkResumePowerSource = {
  on: (event, listener) => { if (event === 'resume') powerMonitor.on('resume', listener); else powerMonitor.on('unlock-screen', listener) },
  removeListener: (event, listener) => { if (event === 'resume') powerMonitor.removeListener('resume', listener); else powerMonitor.removeListener('unlock-screen', listener) },
};
const networkStatus: NetworkStatusSource = { isOnline: () => net.isOnline() };

const cloudResumeSync = new CloudResumeSync({
  files: FilesSyncV1,
  vault: VaultSyncV3,
  preferences: () => getCloudPreferences(),
  isSignedIn: () => signedIn,
});
const networkResume = new NetworkResumeMonitor({ power: powerEvents, net: networkStatus });
networkResume.on('online', () => { cloudResumeSync.handleOnline().catch(() => undefined) });
networkResume.on('online', () => { void import('./orgFiles/OrgFilesDesktopRuntime').then(({ OrgFilesDesktopRuntime }) => OrgFilesDesktopRuntime.currentOrNull()?.wake()).catch(() => undefined) });

/**
 * Native, local-only approval. Default button is Deny; the dialog can only
 * be answered by someone sitting at this machine.
 */
async function promptPairing(req: { label: string; surface: string; code: string }): Promise<boolean> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  const what = req.surface === 'mobile' ? 'A phone' : 'A web browser';
  const opts = {
    type:      'warning' as const,
    buttons:   ['Deny', 'Allow'],
    defaultId: 0,
    cancelId:  0,
    noLink:    true,
    title:     'Allow remote access to this desktop?',
    message:   `${ what } signed in to your Sulla Cloud account wants to control this desktop.`,
    detail:    `Device: ${ req.label }\n\nPairing code: ${ req.code.slice(0, 3) } ${ req.code.slice(3) }\n\n` +
      'Only click Allow if you just asked for this and the same code is showing on that screen. ' +
      'Once allowed, it can chat with Sulla here and run tasks on this computer. You can revoke it any time in Settings → Sulla Cloud.',
  };
  const res = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return res.response === 1;
}

const CLOUD_COMMANDS = new Set(['agent.stop', 'agent.message', 'workflow.run']);

/** Signed Cloud browser commands. SecureDesktopChannel already verified the signature and approval. */
async function runCloudCommand(body: Record<string, any>): Promise<Record<string, unknown>> {
  try {
    if (body.type !== 'workflow.run') return await dispatchCloudAgentCommand(body);
    const workflowId = typeof body.workflowId === 'string' ? body.workflowId : '';
    // Same boundary as agents: only a workflow this Desktop projects to Cloud.
    const { buildWorkflowProjection } = await import('./runtimeProjection/workflows');
    if (!workflowId || !(await buildWorkflowProjection()).some(w => w.id === workflowId)) return { ok: false, error: 'workflow_not_found' };
    const { executeRoutine } = await import('../sullaRoutineTemplateEvents');
    const result = await executeRoutine(workflowId, 'Requested from an approved Sulla Cloud browser');
    CloudRuntimeProjectionSync.changed();
    return { ok: true, executionId: result.executionId };
  } catch (err) {
    console.warn('[CloudLifecycle] Cloud command failed:', err);
    return { ok: false, error: 'command_failed' };
  }
}

function getChannel(): SecureDesktopChannel {
  if (!channel) {
    const dispatch = (body: Record<string, any>, reply: (frame: Record<string, unknown>) => void, respond: (frame: Record<string, unknown>) => void) => getDesktopRelayClient().handleRemoteCommand(body as any, reply, respond);
    ConversationSyncService.setDispatcher(dispatch);
    const slackInbound = new SlackInboundRuntime(new SlackCloudClient());
    const frameRouter = new ServerFrameRouter(slackInbound, frame => ConversationSyncService.handleServerFrame(frame));
    channel = new SecureDesktopChannel({
      prompt:   promptPairing,
      serverDispatch: frame => frameRouter.dispatch(frame),
      dispatch: async(body, reply, respond) => {
        if (body.type === 'conversation_key') {
          // A paired browser asks for a linked conversation's key, wrapped to its RSA-OAEP public key.
          if (typeof body.conversationId !== 'string' || !body.wrapKey || typeof body.wrapKey !== 'object') { respond({ type: 'error', reason: 'invalid_conversation_key_request' }); return }
          reply({ type: 'conversation_key', conversationId: body.conversationId, wrappedKey: ConversationSyncService.wrapKey(body.conversationId, body.wrapKey as JsonWebKey), algorithm: 'RSA-OAEP+A256GCM', keyVersion: 1 });
          return;
        }
        if (CLOUD_COMMANDS.has(body.type)) {
          // requestId lets the browser match the result to its command.
          const requestId = typeof body.requestId === 'string' ? body.requestId.slice(0, 64) : undefined;
          respond({ type: 'command_result', requestId, ...await runCloudCommand(body) });
          return;
        }
        await dispatch(body, reply, respond);
      },
      audit:    (event, detail) => console.log(`[SecureChannel] ${ event } ${ JSON.stringify(detail) }`),
    });
    channel.onStatus(status => {
      broadcast();
      if (status.state === 'connected') slackInbound.drain().catch(err => console.warn('[CloudLifecycle] Slack inbound drain failed:', err));
    });
  }
  return channel;
}

// Linked chats are opted in one by one (or all at once via the
// `conversations` preference), so ConversationSyncService runs whenever the
// Desktop is signed in; it only ever touches conversations that have a link.
async function startConversationSync(): Promise<void> {
  const { SullaSync } = await import('../sync/SullaSyncService');
  SullaSync.start();
}

async function stopConversationSync(): Promise<void> {
  const { SullaSync } = await import('../sync/SullaSyncService');
  SullaSync.stop();
}

async function applySyncPreferences(prefs: CloudPreferences): Promise<void> {
  reconcileSyncDrivers();
  if (!prefs.enabled) {
    await stopConversationSync().catch(() => undefined); ConversationSyncService.stop(); VaultSyncV3.stop(); FilesSyncV1.stop();
    (await import('./orgFiles/OrgFilesDesktopRuntime')).OrgFilesDesktopRuntime.currentOrNull()?.stop(); MemorySyncV1.stop();
    DeviceInstallSync.stop(); CloudRuntimeProjectionSync.stop(); CloudDataSync.stop(); ByoUsageSync.stop(); return;
  }
  if (prefs.conversations) { await startConversationSync(); ConversationSyncService.start(); } else { await stopConversationSync(); ConversationSyncService.stop(); }
  // A revoked or key-refused device never starts device-signed sync (see DeviceSyncGate).
  const deviceTrusted = syncGate.allowsSync(DevicesCloudApi.getState());
  if (prefs.vault && deviceTrusted) VaultSyncV3.start(); else VaultSyncV3.stop();
  if (prefs.files && deviceTrusted) {
    FilesSyncV1.start();
    (await import('./orgFiles/OrgFilesDesktopRuntime')).OrgFilesDesktopRuntime.current().start();
  } else {
    FilesSyncV1.stop();
    (await import('./orgFiles/OrgFilesDesktopRuntime')).OrgFilesDesktopRuntime.currentOrNull()?.stop();
  }
  if (prefs.memory) MemorySyncV1.start(); else MemorySyncV1.stop();
  // Marketplace/installable projections are intentionally not user-syncable.
  DeviceInstallSync.stop(); CloudRuntimeProjectionSync.stop();
  if (prefs.usage) CloudDataSync.start(); else CloudDataSync.stop();
  if (prefs.usage) ByoUsageSync.start(); else ByoUsageSync.stop();
}

// One immutable gate; services are reached lazily (import cycle: vaultSyncV3/filesSyncV1 -> sullaCloudAuth -> here), so nothing is captured by value at load.
const syncGate = new DeviceSyncGate(
  {
    channel: { start: () => getChannel().start(), stop: () => getChannel().stop() },
    vault: { start: () => VaultSyncV3.start(), stop: () => VaultSyncV3.stop() },
    files: {
      start: () => { FilesSyncV1.start(); void import('./orgFiles/OrgFilesDesktopRuntime').then(({ OrgFilesDesktopRuntime }) => OrgFilesDesktopRuntime.current().start()).catch(error => console.warn('[CloudLifecycle] Org Files sync start failed:', error)); },
      stop: () => { FilesSyncV1.stop(); void import('./orgFiles/OrgFilesDesktopRuntime').then(({ OrgFilesDesktopRuntime }) => OrgFilesDesktopRuntime.currentOrNull()?.stop()).catch(() => undefined); },
    },
  },
  async kind => isCloudKindEnabled(await getCloudPreferences(), kind),
);

function installPrefsListener() {
  if (prefsListenerInstalled) return;
  prefsListenerInstalled = true;
  onCloudPreferencesChanged((prefs, changed) => {
    if (!signedIn) return;
    DevicesCloudApi.heartbeat().catch(() => undefined);
    applySyncPreferences(prefs).then(() => {
      if (prefs.enabled && changed.includes('conversations') && prefs.conversations) return ConversationSyncService.linkAll();
    }).catch(err => console.warn('[CloudLifecycle] sync preference change failed:', err));
    broadcast();
  });
  DevicesCloudApi.onStateChange((state) => {
    // Revoked from the dashboard (or key refused): stop the channel, vault and files sync; heartbeats keep
    // polling so a restore (or a re-link) brings them back without a restart.
    syncGate.apply(state, signedIn).catch(() => undefined);
    broadcast();
  });
}

/** Called after a successful sign-in and after restoring a saved session. */
export async function startCloudServices(): Promise<void> {
  signedIn = true;
  CloudLiveEvents.start();
  startSyncDriverSupervisor();
  networkResume.start();
  installPrefsListener();
  const prefs = await getCloudPreferences();
  const deviceId = await DevicesCloudApi.register();
  DevicesCloudApi.startHeartbeat();
  VaultDeviceApproval.start();
  // The channel needs the key enrolled first; if registration failed it
  // retries on its own backoff.
  if (deviceId && syncGate.allowsSync(DevicesCloudApi.getState())) getChannel().start();
  await applySyncPreferences(prefs).catch(err => console.warn('[CloudLifecycle] sync services start failed:', err));
  await startConversationServersA2a().catch(err => console.warn('[CloudLifecycle] Cross-Desktop A2A startup failed:', err instanceof Error ? err.message : 'unknown error'));
  broadcast();
}

export async function stopCloudServices(): Promise<void> {
  signedIn = false;
  await stopConversationServersA2a();
  CloudLiveEvents.stop();
  stopSyncDriverSupervisor();
  networkResume.stop();
  channel?.stop();
  VaultDeviceApproval.stop();
  VaultSyncV3.stop();
  FilesSyncV1.stop();
  (await import('./orgFiles/OrgFilesDesktopRuntime')).OrgFilesDesktopRuntime.currentOrNull()?.stop();
  MemorySyncV1.stop();
  DeviceInstallSync.stop();
  CloudRuntimeProjectionSync.stop();
  CloudDataSync.stop();
  ByoUsageSync.stop();
  await stopConversationSync().catch(() => undefined);
  ConversationSyncService.stop();
  DevicesCloudApi.stopHeartbeat();
  broadcast();
}

export function handleSystemResume(): void {
  if (signedIn) channel?.reconnect();
}

export interface CloudConnectionStatus {
  signedIn:        boolean;
  preferences:     CloudPreferences | null;
  channel:         ReturnType<SecureDesktopChannel['getStatus']> | null;
  device:          ReturnType<typeof DevicesCloudApi.getState>;
  keyFingerprint:  string | null;
  approvedClients: { clientId: string; label: string; surface: string; approvedAt: string; lastUsedAt?: string }[];
  objectSync:      Array<ReturnType<typeof VaultSyncV3.getStatus>[number] | ReturnType<typeof CloudDataSync.getStatus>[number] | ReturnType<typeof MemorySyncV1.getStatus>[number]>;
}

export async function getCloudConnectionStatus(): Promise<CloudConnectionStatus> {
  let fingerprint: string | null = null;
  try { fingerprint = await getDeviceKeyFingerprint() } catch { /* key unreadable */ }
  return {
    signedIn,
    preferences:     await getCloudPreferences().catch(() => null),
    channel:         channel?.getStatus() ?? null,
    device:          DevicesCloudApi.getState(),
    keyFingerprint:  fingerprint,
    approvedClients: ApprovedClients.list().map(({ publicKey: _pk, ...rest }) => rest),
    objectSync:      [...VaultSyncV3.getStatus(), ...CloudDataSync.getStatus(), ...MemorySyncV1.getStatus()],
  };
}

function broadcast() {
  getCloudConnectionStatus().then((status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      try { win.webContents.send('sulla-cloud-connection:status-changed', status) } catch { /* window gone */ }
    }
  }).catch(() => undefined);
}

/** IPC for Settings → Sulla Cloud. Human-driven only. */
export function initCloudConnectionEvents(): void {
  const ipc = getIpcMainProxy(console);

  ipc.handle('sulla-cloud-connection:get-status', async() => getCloudConnectionStatus());

  // Registered with the other Cloud handlers (always present), unlike the extension manager's
  // open-external listener, which only exists once the backend has started.
  ipc.handle('sulla-cloud-connection:open-devices-page', async() => { openUrlInApp('https://sulladesktop.com/cloud/devices.html') });

  // Re-link this computer after Cloud refused its key (device_key_mismatch). Human-driven from the Devices card.
  ipc.handle('sulla-cloud-connection:relink-device', async() => {
    const result = await DevicesCloudApi.relink();
    broadcast();

    return result;
  });

  ipc.handle('sulla-cloud-connection:set-preferences', async(_e: unknown, patch: Partial<Record<keyof CloudPreferences, unknown>>) => {
    await setCloudPreferences(patch ?? {});
    return getCloudConnectionStatus();
  });
  ipc.handle('sulla-cloud-connection:enable-recommended', async() => {
    await enableRecommendedCloudPreferences();
    return getCloudConnectionStatus();
  });

  ipc.handle('sulla-cloud-chat:get-link', async(_e: unknown, conversationId: string) => ConversationSyncService.getLink(conversationId));
  ipc.handle('sulla-cloud-chat:link', async(_e: unknown, conversationId: string, title: string, privacyMode: 'encrypted_bodies'|'metadata_only') => ConversationSyncService.link(conversationId,title,privacyMode));
  ipc.handle('sulla-cloud-chat:unlink', async(_e: unknown, linkId: string, deleteCloudCopy: boolean) => ConversationSyncService.unlink(linkId,deleteCloudCopy));

  ipc.handle('sulla-cloud-connection:revoke-client', async(_e: unknown, clientId: string) => {
    if (typeof clientId === 'string') getChannel().revokeClient(clientId);
    return getCloudConnectionStatus();
  });

  ipc.handle('sulla-cloud-connection:sync-now', async(_e: unknown, kind: CloudDataKind | 'all') => {
    if (kind === 'vault') await VaultSyncV3.syncNow();
    else if (kind === 'all') { await syncRuntimeProjections(true); await CloudDataSync.syncEnabled(true); await MemorySyncV1.syncNow(); await ByoUsageSync.flush(); ConversationSyncService.syncNow().catch(() => undefined); FilesSyncV1.wake(); (await import('./orgFiles/OrgFilesDesktopRuntime')).OrgFilesDesktopRuntime.currentOrNull()?.wake(); }
    else if (kind === 'memory') await MemorySyncV1.syncNow();
    else if (kind === 'usage') { await CloudDataSync.syncNow(kind as ProjectionKind, true); await ByoUsageSync.flush(); }
    return getCloudConnectionStatus();
  });

  ipc.handle('sulla-cloud-connection:delete-cloud-copy', async(_e: unknown, kind: CloudDataKind | 'all') => {
    // Files, chats and passwords have their own encrypted stores; the rest are device projections.
    if (kind === 'vault') await VaultSyncV3.deleteCloudCopy();
    else if (kind === 'files') await FilesSyncV1.deleteAllCloudCopies({ kind: 'human' });
    else if (kind === 'conversations') await ConversationSyncService.deleteAllCloudCopies();
    else if (kind === 'memory') await MemorySyncV1.deleteCloudCopy();
    else if (kind === 'all') { await CloudDataSync.deleteAll(); await MemorySyncV1.deleteCloudCopy(); await FilesSyncV1.deleteAllCloudCopies({ kind: 'human' }); await ConversationSyncService.deleteAllCloudCopies() }
    else await CloudDataSync.deleteCloudCopy(kind);
    return getCloudConnectionStatus();
  });
  ipc.handle('sulla-cloud-vault:list-held', async() => VaultSyncV3.listHeld());
  ipc.handle('sulla-cloud-vault:decide-held', async(_e: unknown, recordId: string, decision: 'approve' | 'reject') => {
    if (typeof recordId !== 'string' || (decision !== 'approve' && decision !== 'reject')) return false;
    return VaultSyncV3.decideHeld(recordId, decision);
  });
  ipc.handle('sulla-cloud-memory:list-pending',async()=>MemorySyncV1.pending());
  ipc.handle('sulla-cloud-memory:decide-pending',async(_e:unknown,id:string,decision:'confirm'|'reject')=>MemorySyncV1.decide(id,decision==='confirm'));
}
