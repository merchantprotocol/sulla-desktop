// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PinnedGoToolchainResolver } from '../../../../../../scripts/lib/tailscale-bundler';

import type { GoCommandOptions, TailscaleGoCommandRunner } from '../../../../../../scripts/lib/tailscale-bundler';

const home = '/Users/test';
const sdkGo = path.join(home, 'sdk', 'go1.27.4', 'bin', 'go');
const dlGo = path.join(home, 'go', 'bin', 'go1.27.4');

class FakeGo implements TailscaleGoCommandRunner {
  readonly calls: { binary: string, args: string[], env: NodeJS.ProcessEnv }[] = [];

  constructor(private readonly versions: Map<string, string>, private readonly onDownload?: () => void) {}

  async run(args: string[], options: GoCommandOptions): Promise<string> {
    const binary = options.goBinary ?? 'go';

    this.calls.push({ binary, args, env: options.env });
    const version = this.versions.get(binary);

    if (version === undefined) throw Object.assign(new Error(`spawn ${ binary } ENOENT`), { code: 'ENOENT' });
    if (args.join(' ') === 'env GOVERSION') return `${ version }\n`;
    if (args.join(' ') === 'env GOBIN GOPATH') return `\n${ path.join(home, 'go') }\n`;
    if (args[0] === 'download') this.onDownload?.();

    return '';
  }
}

const targetEnv = { PATH: '/usr/bin', GOOS: 'darwin', GOARCH: 'amd64', GOTOOLCHAIN: 'local' };

describe('PinnedGoToolchainResolver', () => {
  it('uses go on PATH when it is already the pinned version', async() => {
    const runner = new FakeGo(new Map([['go', 'go1.27.4']]));
    const resolver = new PinnedGoToolchainResolver(runner, home, () => false);

    await expect(resolver.resolve('1.27.4', targetEnv)).resolves.toBe('go');
    expect(runner.calls.every(call => call.env.GOTOOLCHAIN === 'local')).toBe(true);
  });

  it('uses ~/sdk/go<pin> when go on PATH is a different version', async() => {
    const runner = new FakeGo(new Map([['go', 'go1.25.6'], [sdkGo, 'go1.27.4']]));
    const resolver = new PinnedGoToolchainResolver(runner, home, file => file === sdkGo);

    await expect(resolver.resolve('1.27.4', targetEnv)).resolves.toBe(sdkGo);
    expect(runner.calls.some(call => call.args[0] === 'install')).toBe(false);
  });

  it('installs the pinned Go through golang.org/dl when the sdk copy is missing', async() => {
    const installed = new Set<string>();
    const versions = new Map([['go', 'go1.27.5'], [dlGo, 'go1.27.4']]);
    const runner = new FakeGo(versions, () => {
      installed.add(sdkGo);
      versions.set(sdkGo, 'go1.27.4');
    });
    const resolver = new PinnedGoToolchainResolver(runner, home, file => installed.has(file));

    await expect(resolver.resolve('1.27.4', targetEnv)).resolves.toBe(sdkGo);
    const install = runner.calls.find(call => call.args[0] === 'install');

    expect(install?.binary).toBe('go');
    expect(install?.args).toEqual(['install', 'golang.org/dl/go1.27.4@latest']);
    expect(install?.env.GOARCH).toBeUndefined();
    expect(install?.env.GOOS).toBeUndefined();
    expect(runner.calls.find(call => call.args[0] === 'download')?.binary).toBe(dlGo);
  });

  it('fails with the exact install command when no go exists at all', async() => {
    const resolver = new PinnedGoToolchainResolver(new FakeGo(new Map()), home, () => false);

    await expect(resolver.resolve('1.27.4', targetEnv)).rejects.toThrow(
      'Go is not installed; the Mac build needs Go 1.27.4. Install it with: brew install go && go install golang.org/dl/go1.27.4@latest && go1.27.4 download',
    );
  });

  it('rejects an sdk copy that is not the exact pinned version', async() => {
    const runner = new FakeGo(new Map([['go', 'go1.25.6'], [sdkGo, 'go1.27.5']]));
    const resolver = new PinnedGoToolchainResolver(runner, home, file => file === sdkGo);

    await expect(resolver.resolve('1.27.4', targetEnv)).rejects.toThrow('Go toolchain mismatch: expected go1.27.4');
  });
});
