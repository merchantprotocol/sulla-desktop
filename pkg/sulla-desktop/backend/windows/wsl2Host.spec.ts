// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, expect, it, vi } from 'vitest';

import { decodeWslOutput, parseWslDistributionList, SULLA_WSL_DISTRIBUTION, verifyFileSha256, Wsl2Host } from './wsl2Host';

describe('WSL2 host adapter', () => {
  it('parses UTF-8 output and keeps distro names, state, version, and default marker', () => {
    const parsed = parseWslDistributionList('  NAME              STATE           VERSION\n* Ubuntu-24.04      Running         2\n  Debian            Stopped         1\n');

    expect(parsed).toEqual([
      { name: 'Ubuntu-24.04', state: 'running', version: 2, isDefault: true },
      { name: 'Debian', state: 'stopped', version: 1, isDefault: false },
    ]);
  });

  it('decodes WSL UTF-16LE output', () => {
    const output = Buffer.from('  NAME  STATE  VERSION\r\n* Sulla Desktop  Stopped  2\r\n', 'utf16le');

    expect(decodeWslOutput(output)).toContain('Sulla Desktop');
    expect(parseWslDistributionList(output)).toEqual([
      { name: 'Sulla Desktop', state: 'stopped', version: 2, isDefault: true },
    ]);
  });

  it('reports missing WSL without triggering an install or elevation', async() => {
    const run = vi.fn().mockRejectedValue(new Error('ENOENT'));
    const host = new Wsl2Host(run);

    await expect(host.inspect()).resolves.toEqual({ cliAvailable: false, distributions: [], hasWsl2Distro: false, error: 'ENOENT' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(['--list', '--verbose']);
  });

  it('distinguishes an available WSL CLI from actually observed WSL2 distro support', async() => {
    const host = new Wsl2Host(async() => ({ stdout: 'NAME STATE VERSION\n  Ubuntu Stopped 1\n' }));

    await expect(host.inspect()).resolves.toEqual({
      cliAvailable: true,
      distributions: [{ name: 'Ubuntu', state: 'stopped', version: 1, isDefault: false }],
      hasWsl2Distro: false,
    });
  });

  it('imports only a missing distro from absolute Windows asset paths with WSL2 forced', async() => {
    const run = vi.fn()
      .mockResolvedValueOnce({ stdout: 'NAME STATE VERSION\n' })
      .mockResolvedValueOnce({ stdout: '' });
    const verifyAsset = vi.fn().mockResolvedValue(undefined);
    const host = new Wsl2Host(run, verifyAsset);

    await host.importDistribution('C:\\Users\\test\\AppData\\Local\\Sulla\\wsl', 'C:\\Program Files\\Sulla\\resources\\win32\\sulla-wsl-rootfs.tar', 'a'.repeat(64));

    expect(run.mock.calls).toEqual([
      [['--list', '--verbose']],
      [['--import', SULLA_WSL_DISTRIBUTION, 'C:\\Users\\test\\AppData\\Local\\Sulla\\wsl', 'C:\\Program Files\\Sulla\\resources\\win32\\sulla-wsl-rootfs.tar', '--version', '2']],
    ]);
    expect(verifyAsset).toHaveBeenCalledWith('C:\\Program Files\\Sulla\\resources\\win32\\sulla-wsl-rootfs.tar', 'a'.repeat(64));
  });

  it('does not replace a registered distro or accept relative asset paths', async() => {
    const run = vi.fn().mockResolvedValue({ stdout: '* Sulla Desktop Running 2\n' });
    const host = new Wsl2Host(run, vi.fn().mockResolvedValue(undefined));

    await expect(host.importDistribution('C:\\wsl\\sulla', 'C:\\assets\\rootfs.tar', 'a'.repeat(64))).rejects.toThrow(/Refusing to replace/);
    await expect(host.importDistribution('relative\\wsl', 'C:\\assets\\rootfs.tar', 'a'.repeat(64))).rejects.toThrow(/absolute Windows paths/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('refuses to import when the bundled rootfs provenance digest is invalid', async() => {
    const run = vi.fn()
      .mockResolvedValueOnce({ stdout: 'NAME STATE VERSION\n' })
      .mockResolvedValueOnce({ stdout: '' });
    const verifyAsset = vi.fn().mockRejectedValue(new Error('digest mismatch'));
    const host = new Wsl2Host(run, verifyAsset);

    await expect(host.importDistribution('C:\\wsl\\sulla', 'C:\\assets\\rootfs.tar', 'a'.repeat(64))).rejects.toThrow('digest mismatch');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('executes guest commands as argument arrays and terminates only the named distro', async() => {
    const run = vi.fn().mockResolvedValue({ stdout: '' });
    const host = new Wsl2Host(run);

    await host.runInDistribution('/usr/local/bin/sulla-runtime', ['exec', '--', 'printf', '%s', 'value with spaces']);
    await host.terminateDistribution();

    // Contract: run(args, signal). No signal was supplied, so the second argument is undefined.
    expect(run.mock.calls).toEqual([
      [['--distribution', SULLA_WSL_DISTRIBUTION, '--user', 'root', '--exec', '/usr/local/bin/sulla-runtime', 'exec', '--', 'printf', '%s', 'value with spaces'], undefined],
      [['--terminate', SULLA_WSL_DISTRIBUTION]],
    ]);
  });

  it('allows a validated unprivileged distro user while rejecting shell-shaped usernames', async() => {
    const run = vi.fn().mockResolvedValue({ stdout: '' });
    const host = new Wsl2Host(run);

    await host.runInDistribution('/usr/bin/docker', ['info'], 'sulla');
    await expect(host.runInDistribution('/usr/bin/docker', ['info'], 'sulla;id')).rejects.toThrow('Invalid WSL user');

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(['--distribution', SULLA_WSL_DISTRIBUTION, '--user', 'sulla', '--exec', '/usr/bin/docker', 'info'], undefined);
  });

  it('forwards an abort signal to a bounded WSL command', async() => {
    const run = vi.fn().mockResolvedValue({ stdout: '1000' });
    const host = new Wsl2Host(run);
    const signal = new AbortController().signal;

    await host.runInDistribution('/usr/bin/id', ['-u'], 'sulla', signal);

    expect(run).toHaveBeenCalledWith(['--distribution', SULLA_WSL_DISTRIBUTION, '--user', 'sulla', '--exec', '/usr/bin/id', '-u'], signal);
  });

  it('spawns a command as the requested validated Linux user', () => {
    const child = new EventEmitter();
    const processSpawner = { spawn: vi.fn(() => child as any) };
    const host = new Wsl2Host(async() => ({ stdout: '' }), async() => {}, undefined, processSpawner);

    host.spawnInDistribution('/usr/bin/dockerd-rootless.sh', [], {}, 'sulla');

    expect(processSpawner.spawn).toHaveBeenCalledWith(
      path.win32.join(process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe'),
      ['--distribution', SULLA_WSL_DISTRIBUTION, '--user', 'sulla', '--exec', '/usr/bin/dockerd-rootless.sh'],
      { windowsHide: true },
    );
  });

  it('spawns a long-running command in only the app distro without opening a Windows console', () => {
    const child = new EventEmitter();
    const processSpawner = { spawn: vi.fn(() => child as any) };
    const host = new Wsl2Host(async() => ({ stdout: '' }), async() => {}, undefined, processSpawner);

    host.spawnInDistribution('/usr/local/bin/sulla-runtime', ['start', '--data-disk', 'C:\\Users\\Jon\\Sulla Data\\disk.img'], { windowsHide: false });

    expect(processSpawner.spawn).toHaveBeenCalledWith(
      path.win32.join(process.env.WINDIR ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe'),
      ['--distribution', SULLA_WSL_DISTRIBUTION, '--user', 'root', '--exec', '/usr/local/bin/sulla-runtime', 'start', '--data-disk', 'C:\\Users\\Jon\\Sulla Data\\disk.img'],
      { windowsHide: true },
    );
  });

  // risk: privilege escalation / shell injection through the --user argument
  it('accepts login names and non-root numeric UIDs but rejects root-equivalent or shell-shaped users', async() => {
    const run = vi.fn().mockResolvedValue({ stdout: '' });
    const host = new Wsl2Host(run);

    for (const user of ['sulla', '_svc', 'build-user$', '1000', '2147483647']) {
      await host.runInDistribution('/usr/bin/id', ['-u'], user);
      expect(run).toHaveBeenLastCalledWith(['--distribution', SULLA_WSL_DISTRIBUTION, '--user', user, '--exec', '/usr/bin/id', '-u'], undefined);
    }
    const accepted = run.mock.calls.length;

    for (const user of ['0', '00', '0123', '-1', '1000;id', '1 0', '2147483648', '99999999999', '', 'Root', '$(id)', '1e3']) {
      await expect(host.runInDistribution('/usr/bin/id', ['-u'], user)).rejects.toThrow('Invalid WSL user');
      expect(() => host.spawnInDistribution('/usr/bin/id', ['-u'], {}, user)).toThrow('Invalid WSL user');
    }
    expect(run).toHaveBeenCalledTimes(accepted);
  });

  it('spawns a long-running command as a numeric UID', () => {
    const processSpawner = { spawn: vi.fn(() => new EventEmitter() as any) };
    const host = new Wsl2Host(async() => ({ stdout: '' }), async() => {}, undefined, processSpawner);

    host.spawnInDistribution('/usr/bin/dockerd-rootless.sh', [], {}, '1000');

    expect(processSpawner.spawn).toHaveBeenCalledWith(
      expect.any(String),
      ['--distribution', SULLA_WSL_DISTRIBUTION, '--user', '1000', '--exec', '/usr/bin/dockerd-rootless.sh'],
      expect.anything(),
    );
  });
});

describe('verifyFileSha256', () => {
  // risk: a tampered or corrupted rootfs would be imported as Sulla's WSL distro.
  it('accepts a file matching its digest (in either case) and rejects a one-byte change', async() => {
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sulla-wsl-sha-'));

    try {
      const file = path.join(directory, 'rootfs.tar');
      const contents = Buffer.from('sulla wsl rootfs fixture\n');
      const digest = createHash('sha256').update(contents).digest('hex');

      await fs.promises.writeFile(file, contents);
      await expect(verifyFileSha256(file, digest)).resolves.toBeUndefined();
      await expect(verifyFileSha256(file, digest.toUpperCase())).resolves.toBeUndefined();

      const tampered = Buffer.from(contents);

      tampered[0] ^= 0x01;
      await fs.promises.writeFile(file, tampered);
      await expect(verifyFileSha256(file, digest)).rejects.toThrow(/SHA-256 does not match/);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  });
});
