// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => {
  class FakeSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: FakeSocket[] = [];
    readyState = 0;
    sent: string[] = [];
    closed = false;
    private readonly listeners = new Map<string, ((event: any) => void)[]>();

    constructor(readonly url: URL | string) { FakeSocket.instances.push(this); }
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }

    send(data: string): void { this.sent.push(data); }
    close(): void { this.closed = true; this.readyState = 3; }
    emit(type: string, event: unknown = {}): void { for (const listener of this.listeners.get(type) ?? []) listener(event); }
    open(): void { this.readyState = 1; this.emit('open'); }
    deliver(frame: Record<string, unknown>): void { this.emit('message', { data: JSON.stringify(frame) }); }
    frames(): Record<string, unknown>[] { return this.sent.map(raw => JSON.parse(raw)); }
  }

  return {
    FakeSocket,
    userId: vi.fn<() => Promise<string>>(),
    token: vi.fn<() => Promise<string | null>>(),
    contractorId: vi.fn<() => Promise<string>>(),
    deviceId: vi.fn<() => Promise<string>>(),
    signDeviceMessageExact: vi.fn<(...args: unknown[]) => Promise<string>>(),
    signBytes: vi.fn<(...args: unknown[]) => Promise<string>>(),
  };
});

vi.mock('@pkg/main/sullaCloudAuth', () => ({
  getCurrentUserId: fakes.userId,
  getCurrentAccessToken: fakes.token,
  getActiveContractorId: fakes.contractorId,
}));
vi.mock('@pkg/main/deviceIdentity', () => ({ getDesktopDeviceId: fakes.deviceId }));
vi.mock('@pkg/main/cloud/deviceKey', () => ({ signDeviceMessageExact: fakes.signDeviceMessageExact }));
vi.mock('@pkg/main/cloud/device/DesktopDeviceIdentity', () => ({
  desktopDeviceIdentity: () => ({ signBytes: fakes.signBytes }),
}));

import { RemoteChatViewer } from '@pkg/main/cloud/remoteChat/RemoteChatViewer';

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('RemoteChatViewer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', fakes.FakeSocket);
    fakes.FakeSocket.instances = [];
    fakes.userId.mockResolvedValue('account-a');
    fakes.token.mockResolvedValue('viewer-token');
    fakes.contractorId.mockResolvedValue('contractor-a');
    fakes.deviceId.mockResolvedValue('viewer-device-a');
    fakes.signDeviceMessageExact.mockResolvedValue('viewer-proof-sig');
    fakes.signBytes.mockResolvedValue('history-sig');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // Story: A desktop viewer connects to the shared live relay and sends live remote-chat commands without SULLA_SHARED_LIVE_RELAY or historyOnly gates
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235)
  // Catches: RemoteChatViewer refusing to connect without SULLA_SHARED_LIVE_RELAY, appending historyOnly=1, returning historyOnly in context(), or blocking live send frames
  it('connects without historyOnly=1 and allows live relay_inventory, chat, cancel, and receipt sends with SULLA_SHARED_LIVE_RELAY unset or off', async() => {
    vi.stubEnv('SULLA_SHARED_LIVE_RELAY', 'off');
    const emitted: Record<string, unknown>[] = [];
    const viewer = new RemoteChatViewer(frame => emitted.push(frame));
    try {
      await viewer.connect();
      expect(fakes.FakeSocket.instances).toHaveLength(1);
      const socket = fakes.FakeSocket.instances[0];
      const url = new URL(String(socket.url));
      expect(url.pathname).toBe('/relay/account-a');
      expect(url.searchParams.get('role')).toBe('viewer');
      expect(url.searchParams.get('deviceId')).toBe('viewer-device-a');
      expect(url.searchParams.get('token')).toBe('viewer-token');
      expect(url.searchParams.has('historyOnly')).toBe(false);

      socket.open();
      socket.deliver({ type: 'relay_device_challenge', nonce: 'nonce-123' });
      await flush();
      expect(socket.frames()).toContainEqual({ type: 'relay_device_proof', signature: 'viewer-proof-sig' });

      socket.deliver({ type: 'relay_device_ready', workspaceId: 'team-a', historyOnly: true });
      await flush();

      expect(viewer.ready()).toBe(true);
      expect(viewer.context()).toEqual({ accountId: 'account-a', workspaceId: 'team-a', deviceId: 'viewer-device-a' });
      expect('historyOnly' in (viewer.context() ?? {})).toBe(false);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: 'relay_device_ready',
        accountId: 'account-a',
        workspaceId: 'team-a',
        deviceId: 'viewer-device-a',
      }));

      expect(await viewer.send({ type: 'relay_inventory', requestId: 'req-inv-1', cached: [] })).toBe(true);
      expect(await viewer.send({
        type: 'relay_subscribe',
        conversationId: 'remote_thread_123456',
        targetDeviceId: 'host-a',
        subscriptionId: 'sub-1',
      })).toBe(true);
      expect(await viewer.send({
        type: 'chat',
        conversationId: 'remote_thread_123456',
        targetDeviceId: 'host-a',
        userMessageId: 'msg-1',
        providerId: 'openai',
        modelId: 'gpt-4o-mini',
        text: 'hello remote host',
      })).toBe(true);
      expect(await viewer.send({
        type: 'relay_receipt',
        conversationId: 'remote_thread_123456',
        targetDeviceId: 'host-a',
        userMessageId: 'msg-1',
      })).toBe(true);
      expect(await viewer.send({
        type: 'cancel',
        conversationId: 'remote_thread_123456',
        targetDeviceId: 'host-a',
        clientRunId: 'msg-1',
      })).toBe(true);

      const sentTypes = socket.frames().map(frame => frame.type);
      expect(sentTypes).toEqual([
        'relay_device_proof',
        'relay_inventory',
        'relay_subscribe',
        'chat',
        'relay_receipt',
        'cancel',
      ]);
    } finally {
      viewer.reset();
    }
  });
});
