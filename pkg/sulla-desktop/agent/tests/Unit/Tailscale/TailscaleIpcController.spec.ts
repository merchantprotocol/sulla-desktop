// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { TailscaleIpcController } from '@pkg/main/tailscale/TailscaleIpcController';
import { TAILSCALE_IPC, type SullaNetDevice, type TailnetStatus } from '@pkg/shared/tailscale';

vi.mock('electron', () => ({ default: { BrowserWindow: { getAllWindows: () => [] } } }));

describe('TailscaleIpcController', () => {
  it('registers device operations and routes validated device ids to the built-in service', async() => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const ipc = { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler)) };
    const device: SullaNetDevice = {
      deviceId: 'pending-device', hostName: 'new-mac', deviceType: 'mac', approvalState: 'pending', online: false, lastSeen: null,
    };
    const tailscale = {
      status: vi.fn(async() => ({ mode: 'built-in', enabled: true } as TailnetStatus)),
      startLogin: vi.fn(async() => ({ authUrl: null })),
      logout: vi.fn(async() => undefined),
      setEnabled: vi.fn(async() => ({ mode: 'built-in', enabled: true } as TailnetStatus)),
      devices: vi.fn(async() => [device]),
      approveDevice: vi.fn(async() => undefined),
      denyDevice: vi.fn(async() => undefined),
      revokeDevice: vi.fn(async() => undefined),
      on: vi.fn(),
    };
    const broadcast = vi.fn();
    new TailscaleIpcController(ipc as never, tailscale as never, { broadcast }).register();

    await expect(handlers.get(TAILSCALE_IPC.devices)!({})).resolves.toEqual([device]);
    await handlers.get(TAILSCALE_IPC.approveDevice)!({}, ' device-a ');
    await handlers.get(TAILSCALE_IPC.denyDevice)!({}, 'device-b');
    await handlers.get(TAILSCALE_IPC.revokeDevice)!({}, 'device-c');
    expect(tailscale.approveDevice).toHaveBeenCalledWith('device-a');
    expect(tailscale.denyDevice).toHaveBeenCalledWith('device-b');
    expect(tailscale.revokeDevice).toHaveBeenCalledWith('device-c');
    expect(handlers.has(TAILSCALE_IPC.devices)).toBe(true);
    expect(handlers.has(TAILSCALE_IPC.approveDevice)).toBe(true);
    expect(handlers.has(TAILSCALE_IPC.denyDevice)).toBe(true);
    expect(handlers.has(TAILSCALE_IPC.revokeDevice)).toBe(true);
    await expect(handlers.get(TAILSCALE_IPC.approveDevice)!({}, '')).rejects.toThrow('valid network device id');
    expect(tailscale.approveDevice).toHaveBeenCalledTimes(1);
  });

  it('broadcasts device-list and approval-request events on the renderer channels', () => {
    let listener: ((event: any) => void) | undefined;
    const tailscale = {
      status: vi.fn(), startLogin: vi.fn(), logout: vi.fn(), setEnabled: vi.fn(), devices: vi.fn(),
      approveDevice: vi.fn(), denyDevice: vi.fn(), revokeDevice: vi.fn(),
      on: vi.fn((next: (event: any) => void) => { listener = next; return () => undefined }),
    };
    const broadcast = vi.fn();
    new TailscaleIpcController({ handle: vi.fn() } as never, tailscale as never, { broadcast }).register();
    const devices: SullaNetDevice[] = [
      { deviceId: 'approved', hostName: 'iMac', deviceType: 'mac', approvalState: 'approved', online: true, lastSeen: null },
    ];
    const request = { ...devices[0], deviceId: 'pending', approvalState: 'pending' as const };

    listener!({ type: 'devices-changed', devices });
    listener!({ type: 'approval-requested', device: request });

    expect(broadcast).toHaveBeenNthCalledWith(1, TAILSCALE_IPC.devicesChanged, devices);
    expect(broadcast).toHaveBeenNthCalledWith(2, TAILSCALE_IPC.approvalRequested, request);
  });
});
