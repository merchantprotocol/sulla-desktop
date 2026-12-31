// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { TailscaleServeService } from '@pkg/main/remoteWeb/TailscaleServeService';
import type { TailscaleCliProvider, TailscaleCliProviderStatus } from '@pkg/main/remoteWeb/TailscaleCliResolver';

const runningProviderStatus: TailscaleCliProviderStatus = {
  mode: 'built-in', enabled: true, backendState: 'Running', loggedIn: true,
};

function bundledCliProvider(status: TailscaleCliProviderStatus = runningProviderStatus): TailscaleCliProvider {
  return {
    cli: async() => ({ binary: '/bundle/tailscale', baseArgs: [] }),
    status: async() => status,
    agentFor: async() => ({} as never),
  };
}

function runningStatusJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    BackendState:   'Running',
    CurrentTailnet: { Name: 'acct-test' },
    CertDomains:    ['seths-mac.acct-test.n.sulladesktop.com'],
    Self:           {
      DNSName:      'seths-mac.acct-test.n.sulladesktop.com.',
      TailscaleIPs: ['100.64.0.12'],
      UserID:       42,
    },
    User: {
      '42': { LoginName: 'acct-test@sulla' },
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

  it('reports needs_login without exposing a backend auth URL when Sulla Cloud is signed out', async() => {
    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async p => p === '/usr/local/bin/tailscale',
      cliProvider: bundledCliProvider({ mode: 'built-in', enabled: true, backendState: 'NeedsLogin', loggedIn: false }),
      exec:       async(_bin, args) => {
        if (args[0] === 'version') return { stdout: '1.80.0', stderr: '' };
        return {
          stdout: runningStatusJson({ BackendState: 'NeedsLogin', AuthURL: 'synthetic-external-auth-url' }),
          stderr: '',
        };
      },
    });

    const snap = await svc.inspect(8443, 6125, false);
    expect(snap.installed).toBe(true);
    expect(snap.connected).toBe(false);
    expect(snap.authUrl).toBeNull();
    expect(snap.issues.map(i => i.code)).toContain('needs_login');
  });

  it('flags missing HTTPS certificates and port conflicts', async() => {
    const svc = new TailscaleServeService({
      platform:   'darwin',
      pathExists: async p => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      cliProvider: bundledCliProvider(),
      exec:       async(_bin, args) => {
        if (args[0] === 'version') return { stdout: '1.80.0', stderr: '' };
        if (args[0] === 'status') return { stdout: runningStatusJson({ CertDomains: [] }), stderr: '' };
        return {
          stdout: JSON.stringify({
            Web: {
              'seths-mac.acct-test.n.sulladesktop.com:8443': {
                Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } },
              },
            },
          }),
          stderr: '',
        };
      },
    });

    const snap = await svc.inspect(8443, 6125, false);
    expect(snap.binaryPath).toBe('/bundle/tailscale');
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
      cliProvider: bundledCliProvider(),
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
                  'seths-mac.acct-test.n.sulladesktop.com:8443': {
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
    expect(enabled.serveUrl).toBe('https://seths-mac.acct-test.n.sulladesktop.com:8443');
    expect(enabled.tailscaleUserLogin).toBe('acct-test@sulla');
    expect(enabled.issues).toEqual([]);
    expect(probeUrl).toHaveBeenCalledWith(
      'https://seths-mac.acct-test.n.sulladesktop.com:8443/api/remote/v1/health',
      6_000,
      expect.objectContaining({ servername: 'seths-mac.acct-test.n.sulladesktop.com' }),
    );
    expect(calls).toContainEqual(['serve', '--bg', '--https=8443', 'http://127.0.0.1:6125']);

    const disabled = await svc.disableServe(8443, 6125);
    expect(disabled.serveActive).toBe(false);
    expect(calls).toContainEqual(['serve', '--https=8443', 'off']);
  });

  it('uses SULLA_NET_DNS_DOMAIN for the device hostname and never returns a backend auth URL', async() => {
    vi.stubEnv('SULLA_NET_DNS_DOMAIN', 'devices.example.test');
    try {
      const customStatus = runningStatusJson({
        Self: { DNSName: 'mac.acct-test.devices.example.test.', TailscaleIPs: ['100.64.0.12'], UserID: 42 },
        CertDomains: ['mac.acct-test.devices.example.test'],
      });
      const svc = new TailscaleServeService({
        platform: 'darwin',
        cliProvider: bundledCliProvider(),
        exec: async(_bin, args) => args[0] === 'version'
          ? { stdout: '1.106.8', stderr: '' }
          : { stdout: args[0] === 'status' ? customStatus : '{}', stderr: '' },
      });

      const snapshot = await svc.inspect(8443, 6125, false);
      expect(snapshot.dnsName).toBe('mac.acct-test.devices.example.test');
      expect(snapshot.authUrl).toBeNull();
      expect(snapshot.source).toBe('built-in');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('Remote Access over the built-in Tailscale node (C5)', () => {
  const builtInStatus = runningProviderStatus;
  const serveJson = JSON.stringify({ Web: { 'seths-mac.acct-test.n.sulladesktop.com:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:6125' } } } } });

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
    expect(probeUrl).toHaveBeenCalledWith('https://seths-mac.acct-test.n.sulladesktop.com:8443/api/remote/v1/health', 6_000, { agent, servername: 'seths-mac.acct-test.n.sulladesktop.com' });
    expect(commands.every(command => command[0] === '/bundle/tailscale' && command[1] === '--socket=/private/s.sock')).toBe(true);

    agentAvailable = false;
    probeUrl.mockClear();
    const unreachable = await svc.inspect(8443, 6125, true);

    expect(unreachable.reachabilityOk).toBe(false);
    expect(probeUrl).not.toHaveBeenCalled();
  });
});
