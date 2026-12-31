// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { TailscaleCardController } from '@pkg/components/settings/sections/TailscaleCardController';
import { TAILSCALE_IPC, type TailnetStatus } from '@pkg/shared/tailscale';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {} }));

const AUTH_URL = 'https://login.tailscale.com/a/synthetic';

const status = (over: Partial<TailnetStatus> = {}): TailnetStatus => ({
  mode:              'built-in',
  enabled:           true,
  backendState:      'NeedsLogin',
  loggedIn:          false,
  authUrl:           null,
  self:              null,
  tailnetName:       null,
  userLogin:         null,
  httpsCertsEnabled: false,
  version:           '1.106.8',
  ...over,
});
const OFF = status({ mode: 'off', enabled: false, backendState: 'Stopped' });
const RUNNING = status({ backendState: 'Running', loggedIn: true });

/** Fake main process: answers invokes and can push status-changed events. */
function setup() {
  let listener: ((event: unknown, next: TailnetStatus) => void) | undefined;
  const replies: Record<string, () => unknown> = {
    [TAILSCALE_IPC.status]:     () => OFF,
    [TAILSCALE_IPC.setEnabled]: () => status(),
    [TAILSCALE_IPC.login]:      () => ({ authUrl: AUTH_URL }),
    [TAILSCALE_IPC.logout]:     () => { listener?.({}, OFF) },
  };
  const ipc = {
    invoke:         vi.fn(async(channel: string) => replies[channel]()),
    on:             vi.fn((_channel: string, next: typeof listener) => { listener = next }),
    removeListener: vi.fn(),
  };
  const openExternal = vi.fn();
  const card = new TailscaleCardController({
    ipc: ipc as never, openExternal, writeClipboard: vi.fn(async() => undefined),
  });
  const push = (next: TailnetStatus) => listener!({}, next);

  return { card, ipc, openExternal, push, replies };
}

// Story: C2/C4 sign in and out of Tailscale from inside Sulla (Settings card, mockup frame 06)
// Asked by: Jonathon, Dec 30, 2026 (ACCEPTANCE-mac-to-mac.md)
// Protects: signed out -> signing in with a usable link -> connected -> off; failures show as errors
describe('TailscaleCardController', () => {
  it('walks signed-out, signing-in with the login link, connected, then off after sign out', async() => {
    const { card, ipc, openExternal, push } = setup();

    await card.mount();
    expect(card.phase).toBe('signed-out');

    await card.signIn();
    expect(ipc.invoke).toHaveBeenCalledWith(TAILSCALE_IPC.setEnabled, true);
    expect(card.phase).toBe('signing-in');
    expect(card.loginUrl).toBe(AUTH_URL);
    expect(card.loginQrSvg).toContain('<svg');
    expect(openExternal).toHaveBeenCalledWith(AUTH_URL);

    // A poll without the URL must not drop the pending sign-in.
    push(status());
    expect(card.phase).toBe('signing-in');
    expect(card.loginUrl).toBe(AUTH_URL);

    push(RUNNING);
    expect(card.phase).toBe('connected');
    expect(card.loginUrl).toBeNull();

    await card.signOut();
    expect(ipc.invoke).toHaveBeenCalledWith(TAILSCALE_IPC.logout);
    expect(card.phase).toBe('off');
    expect(card.loginUrl).toBeNull();
  });

  it('shows an error when sign-in fails or the backend stops', async() => {
    const { card, push, replies } = setup();

    await card.mount();
    replies[TAILSCALE_IPC.setEnabled] = () => { throw new Error('daemon_failed') };
    await card.signIn();
    expect(card.phase).toBe('error');
    expect(card.busy).toBe(false);

    push(RUNNING);
    push(status({ backendState: 'Stopped' }));
    expect(card.phase).toBe('error');
  });
});
