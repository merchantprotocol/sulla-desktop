// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { TailscaleCliResolver } from '@pkg/main/remoteWeb/TailscaleCliResolver';

describe('TailscaleCliResolver built-in selection', () => {
  it('uses only the CLI selected by the built-in provider, including its socket arguments', async() => {
    const exec = vi.fn(async() => 'version checked');
    const pathExists = vi.fn(async() => true);
    const resolver = new TailscaleCliResolver({
      platform: 'darwin', exec, pathExists,
      provider: {
        status: async() => ({ mode: 'built-in', enabled: true, backendState: 'Running', loggedIn: true }),
        cli: async() => ({ binary: '/bundle/tailscale', baseArgs: ['--socket=/private/sulla.sock'] }),
      },
    });

    await expect(resolver.resolve()).resolves.toEqual({
      cli: { binary: '/bundle/tailscale', baseArgs: ['--socket=/private/sulla.sock'], source: 'built-in' },
      providerStatus: { mode: 'built-in', enabled: true, backendState: 'Running', loggedIn: true },
    });
    expect(exec).toHaveBeenCalledWith('/bundle/tailscale', ['--socket=/private/sulla.sock', 'version'], 4_000);
    expect(pathExists).not.toHaveBeenCalled();
  });

  it('does not scan system CLI candidates when the authoritative provider is unavailable', async() => {
    const exec = vi.fn();
    const pathExists = vi.fn(async() => true);
    const resolver = new TailscaleCliResolver({
      platform: 'darwin', exec: exec as never, pathExists,
      provider: { status: async() => { throw new Error('built-in status unavailable') }, cli: async() => null },
    });

    await expect(resolver.resolve()).resolves.toEqual({ cli: null, providerStatus: null });
    expect(exec).not.toHaveBeenCalled();
    expect(pathExists).not.toHaveBeenCalled();
  });
});
