// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RemoteAccessAuth, type RemoteAuthState, type RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import { RemoteAccessCoordinator, type RemotePairingNotifier } from '@pkg/main/remoteWeb/RemoteAccessCoordinator';
import type { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';
import type { RemoteChatBridge } from '@pkg/main/remoteWeb/RemoteChatBridge';
import type { RemoteTabRegistry } from '@pkg/main/remoteWeb/RemoteTabRegistry';
import type { TailscaleServeService } from '@pkg/main/remoteWeb/TailscaleServeService';
import type { PairedDeviceSummary, RemoteAccessStatus, TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

class MemoryStorage implements RemoteAuthStorage {
  data: RemoteAuthState | null = null;
  async load() { return this.data; }
  async save(state: RemoteAuthState) { this.data = state; }
}

class RecordingNotifier implements RemotePairingNotifier {
  paired: PairedDeviceSummary[] = [];
  devicePaired(session: PairedDeviceSummary): void { this.paired.push(session); }
}

const snapshot = {
  installed:          true,
  connected:          true,
  dnsName:            'seths-mac.acct-test.n.sulladesktop.com',
  tailscaleUserLogin: 'seth@example.com',
  serveActive:        true,
  serveUrl:           'https://seths-mac.acct-test.n.sulladesktop.com:8443',
  issues:             [],
} as unknown as TailscaleStatusSnapshot;

function build(now: () => Date) {
  const auth = new RemoteAccessAuth(new MemoryStorage(), now);
  const tailscale = { inspect: async() => snapshot } as unknown as TailscaleServeService;
  const tabs = { listTabs: () => [], dispose: () => undefined } as unknown as RemoteTabRegistry;
  const chat = { getRunningThreadIds: () => new Set<string>(), dispose: () => undefined } as unknown as RemoteChatBridge;
  const server = {
    isRunning:                () => true,
    getPort:                  () => 6125,
    getConnectedClientCount:  () => 0,
    stop:                     async() => undefined,
  } as unknown as RemoteAccessServer;
  const notifier = new RecordingNotifier();
  const coordinator = new RemoteAccessCoordinator(auth, tailscale, tabs, chat, server, notifier);
  const pushes: RemoteAccessStatus[] = [];
  coordinator.onStatusChange(s => pushes.push(s));
  return { auth, coordinator, notifier, pushes };
}

const tsHeaders = { host: 'seths-mac.acct-test.n.sulladesktop.com:8443', 'tailscale-user-login': 'seth@example.com' };

describe('RemoteAccessCoordinator pairing visibility', () => {
  afterEach(() => { vi.useRealTimers(); });

  // risk: permissions — the pairing QR must only exist after an explicit action and vanish after use
  it('shows the QR only after Pair a device, hides it after a pair, and notifies the desktop', async() => {
    const { auth, coordinator, notifier, pushes } = build(() => new Date());
    await coordinator.initialize();

    const idle = await coordinator.getStatus();
    expect(idle.pairingUrl).toBeNull();
    expect(idle.pairingQrSvg).toBeNull();
    expect(idle.pairingToken).toBeNull();

    const pairing = await coordinator.startPairing();
    expect(pairing.pairingUrl).toContain('#pair=');
    expect(pairing.pairingQrSvg).toContain('<svg');
    expect(pairing.pairingExpiresAt).not.toBeNull();

    const result = await auth.pairDevice(pairing.pairingToken!, 'Seth iPhone', tsHeaders);
    expect(result.ok).toBe(true);
    expect(notifier.paired.map(s => s.deviceName)).toEqual(['Seth iPhone']);
    expect(pushes.at(-1)?.pairingUrl).toBeNull();
    expect(pushes.at(-1)?.sessions).toHaveLength(1);
    expect((await coordinator.getStatus()).pairingUrl).toBeNull();

    // The shown code cannot be reused
    const replay = await auth.pairDevice(pairing.pairingToken!, 'Other', tsHeaders);
    expect(replay.ok).toBe(false);
    expect(notifier.paired).toHaveLength(1);
  });

  // risk: permissions — an expired or cancelled QR must disappear and stop working
  it('hides the QR and rejects the code after expiry or cancel', async() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00.000Z'));
    const { auth, coordinator, pushes } = build(() => new Date());
    await coordinator.initialize();

    const shown = await coordinator.startPairing();
    expect(shown.pairingUrl).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1_000);
    expect(pushes.at(-1)?.pairingUrl).toBeNull();
    const late = await auth.pairDevice(shown.pairingToken!, 'Late', tsHeaders);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.status).toBe(401);

    const again = await coordinator.startPairing();
    const cancelled = await coordinator.cancelPairing();
    expect(cancelled.pairingUrl).toBeNull();
    expect((await auth.pairDevice(again.pairingToken!, 'After cancel', tsHeaders)).ok).toBe(false);
  });
});
