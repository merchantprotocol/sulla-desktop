// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { TailscaleServeService } from '@pkg/main/remoteWeb/TailscaleServeService';

function runningStatusJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    BackendState:   'Running',
    CurrentTailnet: { Name: 'seth.ts.net' },
    CertDomains:    ['seths-mac.tail1234.ts.net'],
    Self:           {
      DNSName:      'seths-mac.tail1234.ts.net.',
      TailscaleIPs: ['100.64.0.12'],
      UserID:       42,
    },
    User: {
      '42': { LoginName: 'seth@example.com' },
    },
    ...overrides,
  });
}

describe('TailscaleServeService', () => {
  it('reports not_installed when no binary candidate responds', async() => {
    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async() => false,
      exec:       async() => { throw new Error('ENOENT'); },
    });

    const snap = await svc.inspect(8443, 6125, false);
    expect(snap.installed).toBe(false);
    expect(snap.connected).toBe(false);
    expect(snap.issues.map(i => i.code)).toContain('not_installed');
  });

  it('reports needs_login with AuthURL when Tailscale is signed out', async() => {
    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async p => p === '/usr/local/bin/tailscale',
      exec:       async(_bin, args) => {
        if (args[0] === 'version') return { stdout: '1.80.0', stderr: '' };
        return {
          stdout: runningStatusJson({ BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/abc123' }),
          stderr: '',
        };
      },
    });

    const snap = await svc.inspect(8443, 6125, false);
    expect(snap.installed).toBe(true);
    expect(snap.connected).toBe(false);
    expect(snap.authUrl).toBe('https://login.tailscale.com/a/abc123');
    expect(snap.issues.map(i => i.code)).toContain('needs_login');
  });

  it('flags missing HTTPS certificates and port conflicts', async() => {
    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async p => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      exec:       async(_bin, args) => {
        if (args[0] === 'version') return { stdout: '1.80.0', stderr: '' };
        if (args[0] === 'status') return { stdout: runningStatusJson({ CertDomains: [] }), stderr: '' };
        return {
          stdout: JSON.stringify({
            Web: {
              'seths-mac.tail1234.ts.net:8443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } },
              },
            },
          }),
          stderr: '',
        };
      },
    });

    const snap = await svc.inspect(8443, 6125, false);
    expect(snap.binaryPath).toBe('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
    expect(snap.httpsCertsEnabled).toBe(false);
    expect(snap.serveConflict).toBe('http://127.0.0.1:9999');
    expect(snap.issues.map(i => i.code)).toEqual(expect.arrayContaining(['https_certs_disabled', 'serve_port_conflict']));
  });

  it('enables tailscale serve on the configured HTTPS port, verifies reachability, and disables cleanly', async() => {
    const calls: string[][] = [];
    let serveOn = false;
    const probeUrl = vi.fn(async() => ({ ok: true, status: 200 }));

    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async p => p === '/usr/local/bin/tailscale',
      probeUrl,
      exec:       async(_bin, args) => {
        calls.push(args);
        if (args[0] === 'version') return { stdout: '1.80.0', stderr: '' };
        if (args[0] === 'status') return { stdout: runningStatusJson(), stderr: '' };
        if (args[0] === 'serve' && args[1] === '--bg') {
          serveOn = true;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'serve' && args[2] === 'off') {
          serveOn = false;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'serve' && args[1] === 'status') {
          return {
            stdout: serveOn
              ? JSON.stringify({
                Web: {
                  'seths-mac.tail1234.ts.net:8443': {
                    Handlers: { '/': { Proxy: 'http://127.0.0.1:6125' } },
                  },
                },
              })
              : '{}',
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const enabled = await svc.enableServe(8443, 6125);
    expect(enabled.serveActive).toBe(true);
    expect(enabled.reachabilityOk).toBe(true);
    expect(enabled.serveUrl).toBe('https://seths-mac.tail1234.ts.net:8443');
    expect(enabled.tailscaleUserLogin).toBe('seth@example.com');
    expect(enabled.issues).toEqual([]);
    expect(probeUrl).toHaveBeenCalledWith('https://seths-mac.tail1234.ts.net:8443/api/remote/v1/health', 6_000);
    expect(calls).toContainEqual(['serve', '--bg', '--https=8443', 'http://127.0.0.1:6125']);

    const disabled = await svc.disableServe(8443, 6125);
    expect(disabled.serveActive).toBe(false);
    expect(calls).toContainEqual(['serve', '--https=8443', 'off']);
  });
});

describe('Remote Access over the built-in Tailscale node (C5)', () => {
  const builtInStatus = { mode: 'built-in' as const, enabled: true, backendState: 'Running', loggedIn: true };
  const serveJson = JSON.stringify({ Web: { 'seths-mac.tail1234.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:6125' } } } } });

  // Story: With built-in Tailscale, Remote Access never acts on the separately installed Tailscale node
  // Asked: 2026-12-30 · Source: Epic C brief C5
  // Catches: falling back to the system CLI when the built-in CLI is unavailable
  it('never runs a system CLI when the built-in node is selected but its CLI is missing', async() => {
    const binaries: string[] = [];
    const svc = new TailscaleServeService({
      platform:    'darwin',
      pathExists:  async() => true,
      exec:        async(binary) => { binaries.push(binary); return { stdout: runningStatusJson(), stderr: '' } },
      cliProvider: { cli: async() => null, status: async() => builtInStatus },
    });

    const snap = await svc.enableServe(8443, 6125);
    await svc.disableServe(8443, 6125);

    expect(snap.serveActive).toBe(false);
    expect(binaries).toEqual([]);
  });

  // Story: Remote Access reachability is checked through the built-in node, the path the phone uses
  // Asked: 2026-12-30 · Source: Epic C brief C5
  // Catches: the health probe using normal networking instead of the tailnet agent
  it('probes through the tailnet agent on the private socket, and not at all without one', async() => {
    const agent = {} as import('http').Agent;
    const probeUrl = vi.fn(async() => ({ ok: true, status: 200 }));
    const commands: string[][] = [];
    let agentAvailable = true;
    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async() => true,
      probeUrl,
      exec:       async(binary, args) => {
        commands.push([binary, ...args]);
        return { stdout: args.includes('serve') ? serveJson : runningStatusJson(), stderr: '' };
      },
      cliProvider: {
        cli:      async() => ({ binary: '/bundle/tailscale', baseArgs: ['--socket=/private/s.sock'] }),
        status:   async() => builtInStatus,
        agentFor: async() => { if (!agentAvailable) throw new Error('not_enabled'); return agent },
      },
    });

    const reachable = await svc.inspect(8443, 6125, true);

    expect(reachable.reachabilityOk).toBe(true);
    expect(probeUrl).toHaveBeenCalledWith('https://seths-mac.tail1234.ts.net:8443/api/remote/v1/health', 6_000, { agent, servername: 'seths-mac.tail1234.ts.net' });
    expect(commands.every(command => command[0] === '/bundle/tailscale' && command[1] === '--socket=/private/s.sock')).toBe(true);

    agentAvailable = false;
    probeUrl.mockClear();
    const unreachable = await svc.inspect(8443, 6125, true);

    expect(unreachable.reachabilityOk).toBe(false);
    expect(probeUrl).not.toHaveBeenCalled();
  });
});
