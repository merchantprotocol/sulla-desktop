// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The relay's paired-Mac trust, bound through the real app entry point. Electron is faked. */
import { describe, expect, it, vi } from 'vitest';

import { MacLinkServices } from '@pkg/main/macLink/pairing/MacLinkServices';

import { MemoryPeerDirectory, peerRecord } from './MacLinkTestKit';

vi.mock('electron', () => ({
  ipcMain:      { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
  app:          { getPath: () => '/tmp/maclink-binding', on: () => undefined, getVersion: () => '0.0.0' },
  powerMonitor: { on: () => undefined, removeListener: () => undefined },
  net:          { isOnline: () => true },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@pkg/utils/logging', () => {
  const log = { log: () => undefined, debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  return { default: new Proxy({}, { get: () => log }) };
});

describe('Mac-to-Mac relay trust', () => {
  // Story 2: Chat from a paired Mac is accepted, and only from a paired Mac
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC1 and AC12
  // Catches: the app never giving the relay the paired-Mac list, so every paired Mac is refused
  it('authorizes a paired Mac and no other once pairing services are installed', async() => {
    const directory = new MemoryPeerDirectory([peerRecord('imac')]);
    MacLinkServices.install(new MacLinkServices(directory, {} as any, {} as any, {} as any, {} as any));
    const { getDesktopRelayClient } = await import('@pkg/main/desktopRelay');

    await vi.waitFor(() => expect(getDesktopRelayClient().pairedPeerAuthorized('imac')).toBe(true));
    expect(getDesktopRelayClient().pairedPeerAuthorized('stranger')).toBe(false);
  });
});
