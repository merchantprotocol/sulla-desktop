// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { NetworkDevicesController } from '@pkg/components/settings/sections/NetworkDevicesController';
import { TAILSCALE_IPC, type SullaNetDevice } from '@pkg/shared/tailscale';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {} }));

const device = (overrides: Partial<SullaNetDevice> & Pick<SullaNetDevice, 'deviceId' | 'hostName'>): SullaNetDevice => ({
  deviceId: overrides.deviceId,
  hostName: overrides.hostName,
  deviceType: 'mac',
  approvalState: 'approved',
  online: true,
  route: 'direct',
  lastSeen: null,
  ...overrides,
});

function setup(initial: SullaNetDevice[] = [], confirmation = true) {
  let devices = [...initial];
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const ipc = {
    invoke: vi.fn(async(channel: string, id?: unknown) => {
      if (channel === TAILSCALE_IPC.devices) return devices;
      if (channel === TAILSCALE_IPC.status) return { deviceId: 'current-mac' };
      const nextState = channel === TAILSCALE_IPC.approveDevice ? 'approved'
        : channel === TAILSCALE_IPC.denyDevice ? 'denied' : 'revoked';
      if (typeof id === 'string') devices = devices.map(item => item.deviceId === id ? { ...item, approvalState: nextState } : item);
      return undefined;
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => listeners.set(channel, listener)),
    removeListener: vi.fn((channel: string) => listeners.delete(channel)),
  };
  const confirmAction = vi.fn(() => confirmation);
  const controller = new NetworkDevicesController({ ipc: ipc as never, confirmAction });
  const push = (channel: string, payload: unknown) => listeners.get(channel)?.({}, payload);

  return { controller, confirmAction, ipc, push };
}

describe('NetworkDevicesController', () => {
  it('labels own-account pending and approved device routes accurately', async() => {
    const { controller } = setup([
      device({ deviceId: 'pending', hostName: 'new-mac', approvalState: 'pending', route: 'cloud' }),
      device({ deviceId: 'direct', hostName: 'imac', route: 'direct' }),
      device({ deviceId: 'cloud', hostName: 'macbook', route: 'cloud' }),
      device({ deviceId: 'offline', hostName: 'travel-mac', online: false, route: 'offline', lastSeen: '2026-12-30T00:00:00.000Z' }),
    ]);

    await controller.mount();

    expect(controller.pendingDevices.map(item => item.deviceId)).toEqual(['pending']);
    expect(controller.approvedDevices.map(item => item.deviceId)).toEqual(['direct', 'cloud', 'offline']);
    expect(controller.routeLabel(controller.devices.find(item => item.deviceId === 'direct')!)).toBe('Direct');
    expect(controller.routeLabel(controller.devices.find(item => item.deviceId === 'cloud')!)).toBe('Via Cloud');
    expect(controller.routeLabel(controller.devices.find(item => item.deviceId === 'offline')!)).toBe('Offline');
  });

  it('auto-opens pending requests, approves or denies them, and remembers a dismissed toast', async() => {
    const { controller, ipc, push } = setup([
      device({ deviceId: 'first', hostName: 'first-mac', approvalState: 'pending' }),
      device({ deviceId: 'second', hostName: 'second-mac', approvalState: 'pending' }),
    ]);

    await controller.mount();
    expect(controller.approvalPrompt?.deviceId).toBe('first');
    expect(controller.approvalPromptSubtitle).toContain('Mac · “first-mac”');

    await controller.approveDevice('first');
    expect(ipc.invoke).toHaveBeenCalledWith(TAILSCALE_IPC.approveDevice, 'first');
    expect(controller.devices.find(item => item.deviceId === 'first')?.approvalState).toBe('approved');
    expect(controller.approvalPrompt?.deviceId).toBe('second');

    await controller.denyDevice('second');
    expect(ipc.invoke).toHaveBeenCalledWith(TAILSCALE_IPC.denyDevice, 'second');
    expect(controller.devices.find(item => item.deviceId === 'second')?.approvalState).toBe('denied');
    expect(controller.approvalPrompt).toBeNull();

    const later = device({ deviceId: 'later', hostName: 'later-mac', approvalState: 'pending' });
    push(TAILSCALE_IPC.approvalRequested, later);
    expect(controller.approvalPrompt?.deviceId).toBe('later');
    controller.dismissApprovalPrompt();
    await controller.refresh();
    expect(controller.approvalPrompt).toBeNull();
  });

  it('requires Frame 06 confirmation before revoking an account device', async() => {
    const { controller, confirmAction, ipc } = setup([
      device({ deviceId: 'work-mac', hostName: 'work-mac', approvalState: 'approved' }),
    ], false);

    await controller.mount();
    await controller.revokeDevice('work-mac');
    expect(confirmAction).toHaveBeenCalledWith('Revoke work-mac? It will lose access to every device on your Sulla network.');
    expect(ipc.invoke).not.toHaveBeenCalledWith(TAILSCALE_IPC.revokeDevice, 'work-mac');

    confirmAction.mockReturnValue(true);
    await controller.revokeDevice('work-mac');
    expect(ipc.invoke).toHaveBeenCalledWith(TAILSCALE_IPC.revokeDevice, 'work-mac');
  });

  it('keeps cross-account Macs separate from own-account prompts and confirms their removal', async() => {
    const otherApproved = device({ deviceId: 'family-mac', hostName: 'family-mac', approvalState: 'approved', isOtherAccount: true });
    const otherPending = device({ deviceId: 'new-family-mac', hostName: 'new-family-mac', approvalState: 'pending', isOtherAccount: true });
    const { controller, confirmAction, ipc, push } = setup([otherApproved, otherPending]);

    await controller.mount();
    expect(controller.otherPeopleMacs.map(item => item.deviceId)).toEqual(['family-mac']);
    expect(controller.pendingDevices).toEqual([]);
    expect(controller.approvalPrompt).toBeNull();

    push(TAILSCALE_IPC.approvalRequested, otherPending);
    await controller.refresh();
    expect(controller.approvalPrompt).toBeNull();
    expect(controller.pendingDevices).toEqual([]);
    expect(confirmAction).not.toHaveBeenCalled();

    await controller.revokeDevice('family-mac');
    expect(confirmAction).toHaveBeenCalledWith('Remove family-mac from your Sulla network?');
    expect(ipc.invoke).toHaveBeenCalledWith(TAILSCALE_IPC.revokeDevice, 'family-mac');
  });
});
