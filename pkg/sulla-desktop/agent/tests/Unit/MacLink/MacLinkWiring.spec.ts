// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * App-startup wiring for Mac to Mac (Epic A): the real startup entry points with Electron, the relay client,
 * the device key and unrelated services faked. Synthetic data only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LoopbackMacLink } from '@pkg/main/macLink/LoopbackMacLink';
import { MacLinkRegistry } from '@pkg/main/macLink/MacLinkRegistry';

import { peerRecord, settle } from './MacLinkTestKit';

const app = vi.hoisted(() => ({
  userData: '',
  ipc:      new Map<string, (...args: any[]) => any>(),
  cloud:    { sent: [] as any[] },
  relay:    {
    directory: undefined as any,
    setPairedPeerDirectory(directory: any) { this.directory = directory },
    pairedPeerAuthorized(id: string) { const peer = this.directory?.get(id); return !!peer && !peer.revokedAt },
    pairedPeerKnown(id: string) { return !!this.directory?.get(id) },
    pairedPeerRevokedOrUnconfigured(id: string) { return !!this.directory?.get(id)?.revokedAt },
    clearPairedPeerRoute() {},
    handlePairedPeerCommand: async() => undefined,
  },
}));

vi.mock('electron', () => {
  const ipcMain = { handle: (name: string, run: any) => app.ipc.set(name, run), removeHandler: () => undefined, on: () => undefined };
  return {
    ipcMain,
    app:           { getPath: () => app.userData, on: () => undefined, getVersion: () => '0.0.0' },
    BrowserWindow: { fromWebContents: () => ({}), getAllWindows: () => [] },
    powerMonitor:  { on: () => undefined, removeListener: () => undefined, off: () => undefined },
    net:           { isOnline: () => true },
  };
});
vi.mock('@pkg/main/desktopRelay', () => ({ getDesktopRelayClient: () => app.relay }));
vi.mock('@pkg/main/cloud/remoteChat/RemoteChatViewer', () => ({
  RemoteChatViewer: class {
    async connect() {}
    context() { return { accountId: 'account-a', workspaceId: 'team-a' } }
    async send(frame: any) { app.cloud.sent.push(frame); return true }
    async history() { return { status: 404 } }
    async checkIdentity() {}
    reset() {}
  },
}));
vi.mock('@pkg/main/cloud/device/DesktopDeviceIdentity', () => ({ desktopDeviceIdentity: () => ({ deviceId: async() => ({ value: 'mac' }) }) }));
vi.mock('@pkg/main/deviceIdentity', () => ({
  getDesktopDeviceId:       async() => 'mac',
  getDesktopDeviceMetadata: async() => ({ deviceId: 'mac', deviceName: 'mac', platform: 'darwin' }),
}));
vi.mock('@pkg/main/cloud/deviceKey', () => ({
  getDevicePublicKey:     async() => Buffer.alloc(32, 2).toString('base64'),
  signDeviceMessageExact: async() => Buffer.alloc(64, 3).toString('base64'),
}));
vi.mock('@pkg/main/remoteWeb/RemoteAccessServiceProvider', () => ({
  remoteAccessProvider: {
    getCoordinator: () => ({ shutdown: async() => undefined, setMacLinkUpgradeHandler: () => undefined, stopMacLinkListener: async() => undefined, ensureMacLinkListener: async() => 6125 }),
    getAuth:        () => ({ initialize: async() => undefined, hasActiveMacPairing: () => false, getConfig: () => ({ httpsPort: 8443 }) }),
  },
}));
vi.mock('@pkg/agent/services/LauncherCapabilityLiveSet', () => ({ launcherCapabilityLiveSet: {} }));
vi.mock('@pkg/agent/services/SchedulerService', () => ({ getSchedulerService: () => ({}) }));
vi.mock('@pkg/agent/services/HeartbeatService', () => ({ getHeartbeatService: () => ({}) }));
vi.mock('@pkg/agent/services/WorkflowSchedulerService', () => ({ getWorkflowSchedulerService: () => ({}) }));
vi.mock('@pkg/agent/services/WorkflowContainerEventBridge', () => ({ getWorkflowContainerEventBridge: () => ({}) }));
vi.mock('@pkg/main/chatCompletionsServer', () => ({ ChatCompletionsServer: class {}, getChatCompletionsServer: () => ({}) }));
vi.mock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: () => ({}) }));
vi.mock('@pkg/main/HeadlessBrowserReaper', () => ({ headlessBrowserReaper: {} }));
vi.mock('@pkg/main/sullaFilesWatcher', () => ({ getSullaFilesWatcher: () => ({}) }));
vi.mock('@pkg/utils/logging', () => {
  const log = { log: () => undefined, debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  return { default: new Proxy({}, { get: () => log }) };
});

const sender = { once: () => undefined, on: () => undefined, isDestroyed: () => false, getURL: () => 'app://x', send: () => undefined, mainFrame: { url: 'app://x' } };
const event = { sender, senderFrame: sender.mainFrame };
const invoke = (name: string, ...args: unknown[]) => app.ipc.get(name)!(event, ...args);

describe('Mac-to-Mac startup wiring', () => {
  beforeAll(async() => {
    app.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-boot-'));
    fs.writeFileSync(path.join(app.userData, 'mac-link-peers.json'), JSON.stringify({
      version: 1, peers: [peerRecord('imac', { addresses: ['http://imac.local:6125'] } as any)],
    }), { mode: 0o600 });
    // Loading the startup module graph cold takes longer than one test's time limit.
    await import('@pkg/main/cloud/remoteChat/ipc');
    await import('@pkg/main/macLink/pairing/MacPairingServiceProvider');
    await import('@pkg/main/startup/ApplicationServiceRegistrations');
  }, 120_000);
  afterAll(() => fs.rmSync(app.userData, { recursive: true, force: true }));

  // Story 5: Existing Cloud remote chat keeps working after Mac to Mac is added, even before any link exists
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief (build on the existing remote chat)
  // Catches: the transport router being built without what it needs, so every remote chat call throws
  it('Cloud remote chat connects and sends through the real IPC', async() => {
    const { initRemoteChatViewerIpc } = await import('@pkg/main/cloud/remoteChat/ipc');
    initRemoteChatViewerIpc();

    await expect(invoke('remote-chat:connect')).resolves.toMatchObject({ accountId: 'account-a' });
    await expect(invoke('remote-chat:send', { type: 'chat', targetDeviceId: 'cloud-host', conversationId: 'c' })).resolves.toBe(true);
    expect(app.cloud.sent).toHaveLength(1);
  });

  // Story 5: Features listening on the link are moved to the real link when startup installs it
  // Asked: 2026-12-30 · Source: Coding Manager brief for Epic A (MacLinkRegistry.onInstall rebind hook)
  // Catches: a consumer that registered early staying bound to the loopback stub
  it('tells early and late consumers about the installed link', () => {
    const link = new LoopbackMacLink('mac');
    const early: unknown[] = [];
    const late: unknown[] = [];
    const stop = MacLinkRegistry.onInstall(installed => early.push(installed));
    MacLinkRegistry.install(link);
    MacLinkRegistry.onInstall(installed => late.push(installed))();

    expect(early.at(-1)).toBe(link);
    expect(late).toEqual([link]);
    stop();
  });

  // Story 5: Once the app has started, the paired iMac can chat with this Mac without anyone opening the composer
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC1 and AC11
  // Catches: startup leaving the stub link in place, or no chat host until a window asks (relay trust: MacLinkRelayBinding.spec)
  it('installs the real link and starts the chat host', async() => {
    const { macPairingProvider } = await import('@pkg/main/macLink/pairing/MacPairingServiceProvider');
    const { initRemoteChatViewerIpc } = await import('@pkg/main/cloud/remoteChat/ipc');
    const { ApplicationServiceRegistrations } = await import('@pkg/main/startup/ApplicationServiceRegistrations');
    const startups = new Map<string, () => Promise<void>>();
    macPairingProvider.register();
    initRemoteChatViewerIpc();
    new ApplicationServiceRegistrations().register({ registerOnce: (name: string, _needs: string[], start: any) => startups.set(name, start) } as any);
    await startups.get('mac-link-chat-host')!();
    await settle(100);

    const link = MacLinkRegistry.instance();
    expect(link).not.toBeInstanceOf(LoopbackMacLink);
    expect(link.localDeviceId()).toBe('mac');
    expect(link.peer('imac')).toBeDefined();
    expect(() => link.handle('chat', () => undefined), 'no chat host is handling messages').toThrow(/already registered/);
    const { macLinkServiceProvider } = await import('@pkg/main/macLink/link/MacLinkServiceProvider');
    await macLinkServiceProvider.stop();
  });
});
