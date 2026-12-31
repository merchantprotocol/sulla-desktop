// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Agent } from 'node:http';

export interface TailscaleCli { binary: string; baseArgs: string[] }
export interface TailscaleCliProviderStatus { mode: 'built-in' | 'system' | 'off'; enabled: boolean; backendState: string; loggedIn: boolean }
export interface TailscaleCliProvider {
  cli(): Promise<TailscaleCli | null>;
  status?(): Promise<TailscaleCliProviderStatus | null>;
  agentFor?(url: string): Promise<Agent>;
}

export interface ResolvedTailscaleCli extends TailscaleCli { source: 'built-in' | 'system' }
export interface TailscaleCliResolution {
  cli: ResolvedTailscaleCli | null;
  providerStatus: TailscaleCliProviderStatus | null;
}

export type ExecCommandFn = (binary: string, args: string[], timeoutMs: number) => Promise<unknown>;
export type PathExistsFn = (candidate: string) => Promise<boolean>;

export interface TailscaleCliResolverDeps {
  provider?: TailscaleCliProvider;
  exec: ExecCommandFn;
  pathExists: PathExistsFn;
  platform: NodeJS.Platform;
}

const DEFAULT_CANDIDATES_BY_PLATFORM: Readonly<Record<string, readonly string[]>> = {
  darwin: [
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/usr/local/bin/tailscale',
    '/opt/homebrew/bin/tailscale',
    'tailscale',
  ],
  linux: [
    '/usr/bin/tailscale',
    '/usr/local/bin/tailscale',
    'tailscale',
  ],
  win32: [
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    'tailscale',
  ],
};

/** Selects and validates a Tailscale CLI without crossing the user's selected node. */
export class TailscaleCliResolver {
  constructor(private readonly deps: TailscaleCliResolverDeps) {}

  async resolve(): Promise<TailscaleCliResolution> {
    const { provider } = this.deps;
    if (provider) {
      let providerStatus: TailscaleCliProviderStatus | null = null;
      if (provider.status) {
        try {
          providerStatus = await provider.status();
        } catch {
          // The injected provider is authoritative. Its outage must not select a
          // separate system node or a binary from /Applications.
          return { cli: null, providerStatus: null };
        }
      }

      if (providerStatus?.mode === 'off') return { cli: null, providerStatus };

      // Use the provider's selected CLI even when it reports system mode. The
      // provider owns node selection; only the explicit no-provider legacy path
      // below is allowed to scan machine-wide binaries.
      const source = providerStatus?.mode === 'system' ? 'system' : 'built-in';
      const cli = await this.getValidatedCli(() => provider.cli());
      return { cli: cli ? { ...cli, source } : null, providerStatus };
    }

    return { cli: await this.resolveSystemCli(), providerStatus: null };
  }

  agentFor(url: string): Promise<Agent | null> {
    if (!this.deps.provider?.agentFor) return Promise.resolve(null);
    return this.deps.provider.agentFor(url);
  }

  private async resolveSystemCli(): Promise<ResolvedTailscaleCli | null> {
    const candidates = DEFAULT_CANDIDATES_BY_PLATFORM[this.deps.platform] ?? ['tailscale'];
    for (const binary of candidates) {
      if (!(await this.deps.pathExists(binary))) continue;
      const cli = await this.getValidatedCli(async() => ({ binary, baseArgs: [] }));
      if (cli) return { ...cli, source: 'system' };
    }
    return null;
  }

  private async getValidatedCli(loadCli: (() => Promise<TailscaleCli | null>) | undefined): Promise<TailscaleCli | null> {
    if (!loadCli) return null;
    try {
      const cli = await loadCli();
      if (!cli) return null;
      await this.deps.exec(cli.binary, [...cli.baseArgs, 'version'], 4_000);
      return cli;
    } catch {
      return null;
    }
  }
}
