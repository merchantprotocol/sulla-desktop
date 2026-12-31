// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { TailscaleCardController } from '@pkg/components/settings/sections/TailscaleCardController';
import { TAILSCALE_IPC, type TailnetApprovalState, type TailnetStatus } from '@pkg/shared/tailscale';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {} }));

const status = (approvalState: TailnetApprovalState, over: Partial<TailnetStatus> = {}): TailnetStatus => ({
  mode:              'built-in',
  enabled:           approvalState !== 'signed_out',
  backendState:      approvalState === 'approved' ? 'Running' : 'NeedsLogin',
  loggedIn:          approvalState === 'approved',
  authUrl:           null,
  self:              null,
  tailnetName:       null,
  userLogin:         null,
  httpsCertsEnabled: false,
  version:           '1.106.8',
  approvalState,
  ...over,
});

function setup(initial: TailnetStatus) {
  let listener: ((event: unknown, next: TailnetStatus) => void) | undefined;
  const replies: Record<string, (...args: unknown[]) => unknown> = {
    [TAILSCALE_IPC.status]:     () => initial,
    [TAILSCALE_IPC.setEnabled]: () => status('waiting_for_cloud'),
  };
  const ipc = {
    invoke:         vi.fn(async(channel: string, ...args: unknown[]) => replies[channel](...args)),
    on:             vi.fn((_channel: string, next: typeof listener) => { listener = next }),
    removeListener: vi.fn(),
  };
  const card = new TailscaleCardController({ ipc: ipc as never });
  const push = (next: TailnetStatus) => listener!({}, next);

  return { card, ipc, push, replies };
}

describe('TailscaleCardController built-in Sulla network states', () => {
  it('renders each cloud-owned approval state without offering an external login flow', async() => {
    const { card, ipc, push } = setup(status('signed_out'));

    await card.mount();
    expect(card.phase).toBe('signed-out');
    expect(card.statusLabel).toBe('Not signed in');

    await card.turnOn();
    expect(card.phase).toBe('waiting-for-cloud');
    expect(card.statusLabel).toBe('Waiting for Cloud');
    expect(card.status?.mode).toBe('built-in');
    expect(card.status?.authUrl).toBeNull();

    push(status('pending_approval'));
    expect(card.phase).toBe('pending-approval');
    expect(card.statusLabel).toBe('Waiting for approval');

    push(status('approved'));
    expect(card.phase).toBe('connected');
    expect(card.statusLabel).toBe('Connected');

    push(status('denied'));
    expect(card.phase).toBe('denied');
    push(status('revoked'));
    expect(card.phase).toBe('revoked');
    push(status('signed_out'));
    expect(card.phase).toBe('signed-out');
    expect(ipc.invoke).not.toHaveBeenCalledWith(TAILSCALE_IPC.login);
  });

  it('turns the built-in runtime off and exposes an actionable error when enablement fails', async() => {
    const { card, ipc, replies } = setup(status('signed_out'));

    await card.mount();
    await card.turnOn();
    expect(ipc.invoke).toHaveBeenLastCalledWith(TAILSCALE_IPC.setEnabled, true);
    expect(card.phase).toBe('waiting-for-cloud');

    replies[TAILSCALE_IPC.setEnabled] = () => { throw new Error('daemon_failed') };
    await card.turnOff();
    expect(card.phase).toBe('error');
    expect(card.busy).toBe(false);
    expect(card.errorMessage).toContain("couldn't connect");
  });
});
