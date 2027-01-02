// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment node

import { tmpdir } from 'node:os';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  type Handler = (...args: any[]) => Promise<any>;
  const handlers = new Map<string, Handler>();
  const sqlStatements: string[] = [];

  return {
    handlers,
    sqlStatements,
    cloudDataSync: {
      getStatus:       vi.fn(() => [{ kind: 'usage', state: 'idle' }]),
      start:           vi.fn(),
      stop:            vi.fn(),
      syncEnabled:     vi.fn(async() => {}),
      syncNow:         vi.fn(async() => {}),
      deleteAll:       vi.fn(async() => {}),
      deleteCloudCopy: vi.fn(async() => {}),
    },
    vaultSyncV3: {
      setPullObserver: vi.fn(),
      getStatus:       vi.fn(() => [{ kind: 'vault', state: 'idle', health: null }]),
      start:           vi.fn(),
      stop:            vi.fn(),
      restart:         vi.fn(),
      syncNow:         vi.fn(async() => {}),
      deleteCloudCopy: vi.fn(async() => {}),
      listHeld:        vi.fn(async() => []),
      decideHeld:      vi.fn(async() => false),
    },
    filesSyncV1: {
      start:                vi.fn(),
      stop:                 vi.fn(),
      restart:              vi.fn(),
      driverHealth:         vi.fn(() => ({ running: false, startedAt: 0, lastAttemptAt: 0, scheduledNextAt: 0 })),
      wake:                 vi.fn(),
      deleteAllCloudCopies: vi.fn(async() => {}),
    },
    conversationSync: {
      setDispatcher:        vi.fn(),
      handleServerFrame:    vi.fn(),
      wrapKey:              vi.fn(),
      start:                vi.fn(),
      stop:                 vi.fn(),
      linkAll:              vi.fn(async() => {}),
      getLink:              vi.fn(async() => null),
      link:                 vi.fn(async() => null),
      unlink:               vi.fn(async() => {}),
      syncNow:              vi.fn(async() => {}),
      deleteAllCloudCopies: vi.fn(async() => {}),
    },
    byoUsageSync: {
      start: vi.fn(),
      stop:  vi.fn(),
      flush: vi.fn(async() => {}),
    },
    syncRuntimeProjections: vi.fn(async() => {}),
    orgFilesWake:           vi.fn(),
  };
});

vi.mock('electron', () => ({
  app:           { on: vi.fn(), getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog:        { showMessageBox: vi.fn(async() => ({ response: 0 })) },
  net:           { isOnline: () => true },
  powerMonitor:  { on: vi.fn(), removeListener: vi.fn() },
}));

vi.mock('@pkg/utils/logging', () => {
  const channel = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { default: new Proxy({}, { get: () => channel }) };
});

vi.mock('@pkg/main/ipcMain', () => ({
  getIpcMainProxy: () => ({
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) => { mocks.handlers.set(channel, handler) },
  }),
}));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:           vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return [] }),
    queryOne:        vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return null }),
    queryAll:        vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return [] }),
    queryWithResult: vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return { rows: [], rowCount: 0 } }),
  },
}));

vi.mock('../../../../main/sync/SullaSyncService', () => ({ SullaSync: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../../../../main/desktopRelay', () => ({ getDesktopRelayClient: () => ({ handleRemoteCommand: vi.fn() }) }));
vi.mock('../../../../main/devicesCloudApi', () => ({
  DevicesCloudApi: {
    getState:      () => ({ registered: true, revoked: false, deviceId: 'dev-1' }),
    onStateChange: vi.fn(),
    register:      vi.fn(async() => 'dev-1'),
    startHeartbeat: vi.fn(),
    stopHeartbeat: vi.fn(),
    heartbeat:     vi.fn(async() => {}),
    relink:        vi.fn(async() => ({ ok: true })),
  },
}));
vi.mock('../../../../main/marketplace/cloudInstall/deviceInstallSync', () => ({ DeviceInstallSync: { stop: vi.fn() } }));
vi.mock('../../../../main/cloud/approvedClients', () => ({ ApprovedClients: { list: () => [] } }));
vi.mock('../../../../main/cloud/cloudSettings', () => ({
  enableRecommendedCloudPreferences: vi.fn(async() => {}),
  getCloudPreferences:               vi.fn(async() => ({ enabled: true, vault: true, files: true, conversations: true, usage: true, memory: true })),
  isCloudKindEnabled:                vi.fn(() => true),
  onCloudPreferencesChanged:         vi.fn(),
  setCloudPreferences:               vi.fn(async() => {}),
}));
vi.mock('../../../../main/cloud/cloudDataSync', () => ({ CloudDataSync: mocks.cloudDataSync }));
vi.mock('../../../../main/cloud/byoUsageSync', () => ({ ByoUsageSync: mocks.byoUsageSync }));
vi.mock('../../../../main/cloud/vaultSyncV3', () => ({ VaultSyncV3: mocks.vaultSyncV3 }));
vi.mock('../../../../main/cloud/vaultDeviceApproval', () => ({ VaultDeviceApproval: { start: vi.fn(), stop: vi.fn() } }));
vi.mock('../../../../main/cloud/filesSyncV1', () => ({ FilesSyncV1: mocks.filesSyncV1 }));
vi.mock('../../../../main/cloud/liveEventsClient', () => ({
  CloudLiveEvents:                     { start: vi.fn(), stop: vi.fn(), isConnected: () => false },
  conversationAgentDmLiveEventBridge:  { onDmChanged: vi.fn() },
  conversationServersLiveEventBridge:  {},
}));
vi.mock('../../../../main/cloud/syncDriverSupervisor', () => ({
  SyncDriverSupervisor: class { start = vi.fn(); stop = vi.fn(); reconcile = vi.fn() },
}));
vi.mock('../../../../main/cloud/networkResumeMonitor', () => ({
  NetworkResumeMonitor: class { start = vi.fn(); stop = vi.fn(); on = vi.fn() },
}));
vi.mock('../../../../main/cloud/A2aWakeCatchUpService', () => ({
  A2aWakeCatchUpService: class { start = vi.fn(); stop = vi.fn() },
}));
vi.mock('../../../../main/cloud/cloudResumeSync', () => ({
  CloudResumeSync: class { handleOnline = vi.fn(async() => {}) },
}));
vi.mock('../../../../main/cloud/deviceKey', () => ({ getDeviceKeyFingerprint: vi.fn(async() => 'fp-synthetic') }));
vi.mock('../../../../main/cloud/device/DeviceSyncGate', () => ({
  DeviceSyncGate: class { allowsSync = vi.fn(() => true); apply = vi.fn(async() => {}) },
}));
vi.mock('../../../../main/cloud/secureChannel', () => ({
  SecureDesktopChannel: class { start = vi.fn(); stop = vi.fn(); reconnect = vi.fn(); revokeClient = vi.fn(); onStatus = vi.fn(); getStatus = vi.fn(() => ({ state: 'disconnected' })) },
}));
vi.mock('../../../../main/cloud/conversationSync', () => ({ ConversationSyncService: mocks.conversationSync }));
vi.mock('@pkg/agent/channels/ServerFrameRouter', () => ({ ServerFrameRouter: class { dispatch = vi.fn() } }));
vi.mock('../../../../main/cloud/slack/SlackCloudClient', () => ({ SlackCloudClient: class {} }));
vi.mock('../../../../main/cloud/slack/SlackInboundRuntime', () => ({ SlackInboundRuntime: class { drain = vi.fn(async() => {}) } }));
vi.mock('../../../../main/cloud/runtimeProjection/sync', () => ({
  CloudRuntimeProjectionSync: { stop: vi.fn(), changed: vi.fn() },
  syncRuntimeProjections:     mocks.syncRuntimeProjections,
}));
vi.mock('@pkg/agent/tools/agents/cloudProjection', () => ({ dispatchCloudAgentCommand: vi.fn(async() => ({ ok: true })) }));
vi.mock('../../../../main/ConversationServersCloudClient', () => ({ ConversationServersCloudClient: class {} }));
vi.mock('../../../../main/cloud/ConversationAgentRegistrarProvider', () => ({ conversationAgentRegistrarProvider: {} }));
vi.mock('../../../../main/cloud/ConversationServerA2aThreadLedgerProvider', () => ({ conversationServerA2aThreadLedgerProvider: {} }));
vi.mock('../../../../main/cloud/ConversationServersA2aRuntime', () => ({
  ConversationServersA2aRuntime: class { start = vi.fn(async() => {}); stop = vi.fn(async() => {}) },
}));
vi.mock('../../../../main/cloud/ConversationServersA2aRuntimeFactories', () => ({
  ConversationServersA2aAgentChangeSource: class {},
  ConversationServersA2aListenerFactory:   class {},
  ConversationServersA2aRegistrarFactory:  class {},
}));
vi.mock('@pkg/agent/services/ConversationServerA2aCursorRepository', () => ({ ConversationServerA2aThreadLedgerRepository: class {} }));
vi.mock('../../../../main/deviceIdentity', () => ({ getDesktopDeviceId: vi.fn(async() => 'dev-1') }));
vi.mock('@pkg/main/power/InboundWakeHold', () => ({
  InboundWakeHold: { SIGNAL_HOLD_MS: 1000 },
  inboundWakeHold: { hold: vi.fn() },
}));
vi.mock('@pkg/main/power/RemoteAccessKeepAwake', () => ({
  RemoteAccessKeepAwakeIpc: class { register = vi.fn() },
  remoteAccessKeepAwake:    { start: vi.fn(async() => {}) },
}));
vi.mock('@pkg/main/power/A2aWakeAssertionService', () => ({
  A2aWakeAssertionIpc:                 class { register = vi.fn() },
  A2aWakeAssertionService:             class { start = vi.fn(async() => {}); stop = vi.fn(); setRegistrationCount = vi.fn(); refreshSetting = vi.fn(async() => {}) },
  ElectronA2aPowerSaveBlockerAdapter:  class {},
  SullaA2aWakeAssertionSettings:       class {},
}));
vi.mock('@pkg/window', () => ({ openUrlInApp: vi.fn() }));
vi.mock('../../../../main/cloud/orgFiles/OrgFilesDesktopRuntime', () => ({
  OrgFilesDesktopRuntime: { currentOrNull: () => ({ wake: mocks.orgFilesWake, stop: vi.fn() }) },
}));

describe('cloudLifecycle after v7 memorySyncV1 removal', () => {
  let getCloudConnectionStatus: typeof import('../../../../main/cloud/cloudLifecycle').getCloudConnectionStatus;

  beforeAll(async() => {
    const lifecycle = await import('../../../../main/cloud/cloudLifecycle');
    getCloudConnectionStatus = lifecycle.getCloudConnectionStatus;
    lifecycle.initCloudConnectionEvents();
  });

  beforeEach(() => {
    mocks.sqlStatements.length = 0;
    vi.clearAllMocks();
  });

  // Story: Retiring v7 memory sync leaves cloud sync-now IPC working cleanly for 'memory' and 'all' without touching subject_memory.*
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC3)
  // Catches: sync-now throwing or invoking removed MemorySyncV1 / subject_memory queries
  it('treats sync-now("memory") as a safe no-op and completes sync-now("all") without touching subject_memory', async() => {
    const syncNow = mocks.handlers.get('sulla-cloud-connection:sync-now');
    expect(syncNow).toBeTypeOf('function');

    const memoryStatus = await syncNow!({}, 'memory');
    expect(memoryStatus.objectSync.map((entry: { kind: string }) => entry.kind)).toEqual(['vault', 'usage']);
    expect(mocks.cloudDataSync.syncNow).not.toHaveBeenCalled();
    expect(mocks.cloudDataSync.syncEnabled).not.toHaveBeenCalled();
    expect(mocks.vaultSyncV3.syncNow).not.toHaveBeenCalled();
    expect(mocks.filesSyncV1.wake).not.toHaveBeenCalled();
    expect(mocks.sqlStatements).toEqual([]);

    const allStatus = await syncNow!({}, 'all');
    expect(allStatus.objectSync.map((entry: { kind: string }) => entry.kind)).toEqual(['vault', 'usage']);
    expect(mocks.syncRuntimeProjections).toHaveBeenCalledWith(true);
    expect(mocks.cloudDataSync.syncEnabled).toHaveBeenCalledWith(true);
    expect(mocks.byoUsageSync.flush).toHaveBeenCalledOnce();
    expect(mocks.conversationSync.syncNow).toHaveBeenCalledOnce();
    expect(mocks.filesSyncV1.wake).toHaveBeenCalledOnce();
    expect(mocks.orgFilesWake).toHaveBeenCalledOnce();
    expect(mocks.sqlStatements.filter(sql => /subject_memory/i.test(sql))).toEqual([]);
  });

  // Story: Deleting the retired 'memory' cloud copy is a safe no-op that never falls through to CloudDataSync.deleteCloudCopy
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC3)
  // Catches: missing else-if guard letting kind === 'memory' fall through to CloudDataSync.deleteCloudCopy('memory')
  it('handles delete-cloud-copy("memory") as a no-op without falling through to CloudDataSync', async() => {
    const deleteCloudCopy = mocks.handlers.get('sulla-cloud-connection:delete-cloud-copy');
    expect(deleteCloudCopy).toBeTypeOf('function');

    await deleteCloudCopy!({}, 'memory');

    expect(mocks.cloudDataSync.deleteCloudCopy).not.toHaveBeenCalled();
    expect(mocks.cloudDataSync.deleteAll).not.toHaveBeenCalled();
    expect(mocks.vaultSyncV3.deleteCloudCopy).not.toHaveBeenCalled();
    expect(mocks.filesSyncV1.deleteAllCloudCopies).not.toHaveBeenCalled();
    expect(mocks.conversationSync.deleteAllCloudCopies).not.toHaveBeenCalled();
    expect(mocks.sqlStatements).toEqual([]);

    // Sanity contrast: active projection kinds still route to CloudDataSync.deleteCloudCopy.
    await deleteCloudCopy!({}, 'usage');
    expect(mocks.cloudDataSync.deleteCloudCopy).toHaveBeenCalledWith('usage');
  });

  // Story: Legacy cloud-memory pending IPC handlers remain safe stubs and connection status omits MemorySyncV1
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC3)
  // Catches: renderer IPC crashes on retired cloud-memory channels or stale memory entry in objectSync status
  it('returns empty/false from retired cloud-memory IPC stubs and omits memory from objectSync status', async() => {
    const listPending = mocks.handlers.get('sulla-cloud-memory:list-pending');
    const decidePending = mocks.handlers.get('sulla-cloud-memory:decide-pending');
    expect(listPending).toBeTypeOf('function');
    expect(decidePending).toBeTypeOf('function');

    await expect(listPending!({})).resolves.toEqual([]);
    await expect(decidePending!({}, 'rec-1', 'confirm')).resolves.toBe(false);

    const status = await getCloudConnectionStatus();
    expect(status.objectSync).toEqual([
      { kind: 'vault', state: 'idle', health: null },
      { kind: 'usage', state: 'idle' },
    ]);
    expect(status.objectSync.some(entry => String(entry.kind) === 'memory')).toBe(false);
  });
});

// Story: Jonathon's external Cloud startup wakes deferred adoption, but adoption-owned startup cannot wake itself.
// Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC5; Opus EPIC-MF-1
// Catches: suppressed internal startup still notifying adoption, or normal startup losing deferred adoption wakeup.
it('notifies deferred adoption only for external Cloud startup', async() => {
  const { vaultSyncAdoptionService } = await import('../../../../main/cloud/VaultSyncAdoptionService');
  const notified = vi.spyOn(vaultSyncAdoptionService, 'onVaultUnlockedOrSessionReady').mockResolvedValue(undefined);
  const lifecycle = await import('../../../../main/cloud/cloudLifecycle');
  try {
    const { getCloudPreferences } = await import('../../../../main/cloud/cloudSettings');
    vi.mocked(getCloudPreferences).mockResolvedValue({ enabled: false } as Awaited<ReturnType<typeof getCloudPreferences>>);
    await lifecycle.startCloudServices({ notifyAdoption: false });
    expect(notified).not.toHaveBeenCalled();
    await lifecycle.startCloudServices();
    expect(notified).toHaveBeenCalledOnce();
  } finally { notified.mockRestore(); }
});
