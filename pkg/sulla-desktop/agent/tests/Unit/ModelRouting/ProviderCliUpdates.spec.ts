// SPDX-License-Identifier: GPL-2.0-or-later
import { spawnSync } from 'node:child_process';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildAntigravityCliInstallCommand, buildProviderCliInstallCommand, checkProviderCliVersions, newerCliRelease,
  installConfirmedProviderCli, getWorkerImageCliVersion, ProviderCliUpdateError, providerCliUpdateStageFromOutput,
} from '@pkg/backend/providerCliUpdates';
import { assertConfirmedCliUpdate, withConfirmedCliUpdate } from '@pkg/shared/providerCliUpdateAuthority';

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), run: vi.fn(), cliStatus: vi.fn(), fenceRun: vi.fn(), clearAntigravityStatus: vi.fn() }));
// The install joins the provider CLI cache lease fence; here it is a pass-through spy (no database).
vi.mock('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime', () => ({ providerCliCacheRuntime: { fence: { run: mocks.fenceRun } } }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: mocks.get, set: mocks.set } }));
vi.mock('@pkg/agent/tools/util/CommandRunner', () => ({ runCommand: mocks.run }));
vi.mock('@pkg/agent/services/GuestRuntimeTransport', () => ({ getGuestRuntimeIdentity: () => ({ uid: 10001, gid: 10001 }) }));
vi.mock('@pkg/backend/sullaServiceImages', () => ({ resolveSullaServiceImage: () => ({ image: 'owned-fixture' }) }));
vi.mock('electron', () => ({ app: { getVersion: () => 'test' } }));
vi.mock('@pkg/agent/tools/models/shared', () => ({
  CLI_PROVIDERS: {
    'claude-code': { command: 'claude' },
    codex:         { command: 'codex' },
    opencode:      { command: 'opencode' },
    cursor:        { command: 'cursor-agent' },
    antigravity:   { command: 'agy' },
  },
  getCliStatus: mocks.cliStatus,
  clearAntigravityStatus: mocks.clearAntigravityStatus,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockResolvedValue({});
  mocks.set.mockResolvedValue(undefined);
  mocks.fenceRun.mockImplementation(async(operation: () => Promise<unknown>) => await operation());
  mocks.run.mockImplementation((_command: string, args: string[] = []) => {
    const selectedMount = args.find(argument => argument.includes('/opt/sulla-provider-clis/'));
    const version = selectedMount?.match(/\/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?):\/opt/)?.[1];
    const provider = args[args.indexOf('--entrypoint') + 1] || 'claude';
    return { exitCode: 0, stdout: `${ provider } ${ version || '2.1.9' }`, stderr: '' };
  });
  mocks.cliStatus.mockImplementation((provider: string) => ({ installed: true, version: `${ provider } 2.1.9` }));
  vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
    const name = String(url).includes('%40openai%2Fcodex') ? '@openai/codex' : '@anthropic-ai/claude-code';
    return { ok: true, json: () => ({ name, version: name === '@openai/codex' ? '0.163.0' : '2.2.0' }) };
  }));
});

describe('provider CLI inventory and confirmed versioned updates', () => {
  it('checks every connected CLI provider and reports VM and worker image versions separately', async() => {
    const rows = await checkProviderCliVersions(['claude-code', 'codex', 'opencode', 'cursor', 'not-a-provider']);
    expect(rows.map(row => row.provider)).toEqual(['claude-code', 'codex', 'opencode', 'cursor']);
    expect(rows[0]).toMatchObject({ vmInstalled: 'claude-code 2.1.9', imageInstalled: 'claude 2.1.9', installedVersion: '2.1.9', latest: '2.2.0', updateAvailable: true, updateSupported: true });
    expect(rows[1]).toMatchObject({ vmInstalled: 'codex 2.1.9', imageInstalled: 'codex 2.1.9', latest: '0.163.0', updateSupported: true });
    expect(rows[2]).toMatchObject({ vmInstalled: 'opencode 2.1.9', updateSupported: false, updateAvailable: false });
    expect(rows[3]).toMatchObject({ vmInstalled: 'cursor 2.1.9', updateSupported: false, updateAvailable: false });
    expect(rows[2].error).toMatch(/no safe versioned worker package update path/);
    expect(mocks.cliStatus).toHaveBeenCalledTimes(4);
  });

  it('compares stable and prerelease versions without offering downgrades', () => {
    expect(newerCliRelease('2.2.1 (Claude Code)', '2.2.0')).toBe(false);
    expect(newerCliRelease('2.1.9 (Claude Code)', '2.2.0')).toBe(true);
    expect(newerCliRelease('2.2.0-beta.2', '2.2.0-beta.10')).toBe(true);
    expect(newerCliRelease('2.2.0-beta.10', '2.2.0-beta.2')).toBe(false);
    expect(newerCliRelease('2.2.0-beta.10', '2.2.0')).toBe(true);
    expect(newerCliRelease('2.2.0', '2.2.0-beta.10')).toBe(false);
  });

  it('builds a syntactically valid locked install with pre-install audit and worker-UID read-only smoke', () => {
    const script = buildProviderCliInstallCommand('claude-code', '2.2.0', '/mnt/data/sulla/provider-clis/claude-code/2.2.0', 'owned-fixture', 10001, 10001);
    const syntax = spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);
    const install = script.slice(script.indexOf('\nelse\n'));
    const lockIndex = install.indexOf('package-lock-only');
    const auditIndex = install.indexOf('package-lock.json', lockIndex);
    const ciIndex = install.indexOf('npm ci');
    expect(lockIndex).toBeGreaterThan(-1);
    expect(auditIndex).toBeGreaterThan(lockIndex);
    expect(auditIndex).toBeLessThan(ciIndex);
    expect(script).toContain('--ignore-scripts --engine-strict');
    expect(script).toContain('axios');
    expect(script).toContain('1.14.1');
    expect(script).toContain('0.30.4');
    expect(script).toContain('plain-crypto-js');
    expect(script).toContain('4.2.1');
    expect(script).toContain('--network=none --read-only');
    expect(script).toContain('--user 10001:10001');
    expect(script).toContain('"$stage:/opt/sulla-cli-check:ro"');
    expect(script).toContain('/bin/busybox mktemp');
    expect(script).toContain('/bin/busybox chmod');
    expect(script).toContain('mv "$stage" "$prefix"');
    expect(script.indexOf('mv "$stage" "$prefix"')).toBeGreaterThan(script.indexOf('--volume'));
    expect(script).toContain('SULLA_CLI_UPDATE_FAILURE');
    expect(script).toContain('phase=worker-abi');
    expect(script).toContain('uname -m');
    expect(script).toContain('process.report');
    expect(script).toContain('--libc="$worker_libc" --os=linux --cpu="$worker_cpu"');
    expect(script).toContain('phase=native-materialization');
    expect(script).toContain('optionalDependencies');
    expect(script).toContain('path containment check failed');
    expect(script).toContain('regular file');
    expect(script).toContain("native_package='@anthropic-ai/claude-code'-linux-");
    expect(script).toContain('phase=dependency-lock');
    expect(script).toContain('phase=dependency-audit');
    expect(script).toContain('phase=worker-smoke');
  });

  it('derives an image-default version from the worker binary and never the VM helper', async() => {
    mocks.run.mockResolvedValue({ exitCode: 0, stdout: 'codex 0.170.0', stderr: '' });

    await expect(getWorkerImageCliVersion('codex')).resolves.toBe('0.170.0');
    expect(mocks.cliStatus).not.toHaveBeenCalled();
    expect(mocks.run).toHaveBeenCalledWith('docker', expect.arrayContaining(['--entrypoint', 'codex']), expect.objectContaining({ runInGuest: true }));
  });

  it('requires owner confirmation and preserves existing provider selections on success', async() => {
    expect(() => assertConfirmedCliUpdate()).toThrow('require confirmation');
    mocks.get.mockResolvedValue({ codex: '0.162.1' });
    await withConfirmedCliUpdate(async() => {
      await installConfirmedProviderCli('claude-code', '2.2.0');
    });
    const [command, args, options] = mocks.run.mock.calls[0];
    expect(command).toContain('package-lock-only');
    expect(args).toEqual([]);
    expect(options).toMatchObject({ runInGuest: true, timeoutMs: 240_000 });
    expect(mocks.set).toHaveBeenCalledWith('approvedProviderCliVersions', { codex: '0.162.1', 'claude-code': '2.2.0' }, 'json');
    expect(() => assertConfirmedCliUpdate()).toThrow();
  });

  // risk: data loss — a prune running between install and selection publish could delete the new CLI.
  it('installs and publishes the new selection while holding the CLI cache lease', async() => {
    let inFence = false;
    const publishedInFence: boolean[] = [];
    mocks.fenceRun.mockImplementation(async(operation: () => Promise<unknown>) => {
      inFence = true;
      try { return await operation() } finally { inFence = false }
    });
    mocks.set.mockImplementation(async() => { publishedInFence.push(inFence) });
    await withConfirmedCliUpdate(() => installConfirmedProviderCli('claude-code', '2.2.0'));
    expect(mocks.fenceRun).toHaveBeenCalledTimes(1);
    expect(publishedInFence).toEqual([true]);
  });

  it('does not change the selected version when worker-UID smoke or saved settings validation fails', async() => {
    // Child output (stdout) cannot forge the stage; only the dedicated marker channel (stderr) counts.
    mocks.run.mockResolvedValue({ exitCode: 1, stdout: 'SULLA_CLI_UPDATE_FAILURE:dependency-install\nsecret-token', stderr: 'SULLA_CLI_UPDATE_FAILURE:worker-smoke\n' });
    const failure = await withConfirmedCliUpdate(() => installConfirmedProviderCli('claude-code', '2.2.0')).catch(error => error);
    expect(failure).toBeInstanceOf(ProviderCliUpdateError);
    expect(failure).toMatchObject({ stage: 'worker-smoke' });
    expect(failure.message).toContain('running the read-only worker smoke check');
    expect(failure.message).toContain('current selection was preserved');
    expect(failure.message).not.toContain('secret-token');
    expect(mocks.set).not.toHaveBeenCalled();

    mocks.run.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' });
    mocks.get.mockResolvedValue([]);
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('claude-code', '2.2.0')))
      .rejects.toThrow('Saved provider CLI selections are invalid');
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it('accepts only known static failure markers and never surfaces command output', () => {
    expect(providerCliUpdateStageFromOutput('npm output\nSULLA_CLI_UPDATE_FAILURE:dependency-install\ntoken=secret')).toBe('dependency-install');
    expect(providerCliUpdateStageFromOutput('SULLA_CLI_UPDATE_FAILURE:worker-smoke; cat /tmp/secret')).toBeUndefined();
    expect(providerCliUpdateStageFromOutput('secret environment output')).toBeUndefined();
  });

  it('rechecks the exact publisher release and rejects unsafe provider or version input before guest execution', async() => {
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('codex', '0.163.0; touch /tmp/bad'))).rejects.toThrow('Unsupported');
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('opencode', '1.0.0'))).rejects.toThrow('Unsupported');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => ({ name: '@anthropic-ai/claude-code', version: '2.2.1' }) }));
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('claude-code', '2.2.0'))).rejects.toThrow('release changed');
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });
});

describe('antigravity manifest-backed versioned CLI updates', () => {
  const validSha512 = 'a'.repeat(128);
  const manifestUrl = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-123/linux-arm/cli_linux_arm64.tar.gz';
  const manifestBody = { version: '1.6.2', url: manifestUrl, sha512: validSha512 };

  it('checks antigravity using VM version when unpinned and selected worker version when pinned', async() => {
    mocks.cliStatus.mockResolvedValue({ installed: true, version: '1.6.1' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => manifestBody }));

    const [unpinned] = await checkProviderCliVersions(['antigravity']);
    expect(unpinned).toMatchObject({
      provider: 'antigravity',
      vmInstalled: '1.6.1',
      imageInstalled: undefined,
      installed: '1.6.1',
      installedVersion: '1.6.1',
      latest: '1.6.2',
      updateSupported: true,
      updateAvailable: true,
    });
    expect(unpinned.error).toBeUndefined();

    mocks.get.mockResolvedValue({ antigravity: '1.6.2' });
    mocks.run.mockResolvedValue({ exitCode: 0, stdout: '1.6.2', stderr: '' });
    const [pinned] = await checkProviderCliVersions(['antigravity']);
    expect(pinned).toMatchObject({
      provider: 'antigravity',
      installed: '1.6.2',
      installedVersion: '1.6.2',
      latest: '1.6.2',
      updateSupported: true,
      updateAvailable: false,
    });
    expect(pinned.error).toBeUndefined();
    expect(mocks.run).toHaveBeenCalledWith(
      'docker',
      expect.arrayContaining([
        '--volume', '/mnt/data/sulla/provider-clis/antigravity/1.6.2:/opt/sulla-provider-clis/antigravity:ro',
        '--entrypoint', '/opt/sulla-provider-clis/antigravity/agy',
      ]),
      expect.objectContaining({ runInGuest: true }),
    );
  });

  it('builds a syntactically valid SHA-512 verified install command with glibc check, smoke check, and safe atomic VM sync', () => {
    const script = buildAntigravityCliInstallCommand(
      { version: '1.6.2', url: manifestUrl, sha512: validSha512, cpu: 'arm64' },
      '/mnt/data/sulla/provider-clis/antigravity/1.6.2',
      'owned-fixture',
      10001,
      10001,
    );
    const syntax = spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);
    expect(script).toContain('phase=worker-abi');
    expect(script).toContain('[ "$worker_libc" = glibc ]');
    expect(script).toContain('sha512sum "$payload"');
    expect(script).toContain(validSha512);
    expect(script).toContain('tar -xzf "$payload" -C "$stage" antigravity');
    expect(script).toContain('--network=none --read-only');
    expect(script).toContain('--input-format');
    expect(script).toContain('--output-format');
    expect(script).toContain('acp --help');
    expect(script).toContain('--login');
    expect(script.indexOf('mv "$stage" "$prefix"')).toBeGreaterThan(script.indexOf('phase=worker-smoke'));
    expect(script).toContain('vm_dir="$HOME/.local/share/sulla/antigravity/bin"');
    expect(script).toContain('if "$prefix/agy" --version >/dev/null 2>&1; then');
    expect(script).toContain('--label com.sulla.workload=antigravity-vm-helper');
    expect(script).toContain('--volume "$HOME/.gemini:/root/.gemini"');
    expect(script).toContain('--volume "$HOME/.config:/root/.config"');
    expect(script).toContain('--volume "$HOME/.cache:/root/.cache"');
    expect(script).toContain('"$vm_tmp" --version >/dev/null 2>&1 && /bin/busybox mv -f "$vm_tmp" "$vm_dir/agy"');
    expect(script).toContain('/bin/busybox rm -f "$vm_tmp"');
    expect(script.indexOf('mv -f "$vm_tmp" "$vm_dir/agy"')).toBeGreaterThan(script.indexOf('mv "$stage" "$prefix"'));
    // Extract and syntax-check the emitted container wrapper block itself.
    const wrapperHeader = spawnSync('sh', ['-c', `printf '#!/bin/sh\\nset -eu\\n'; printf 'PREFIX=%s\\nIMAGE=%s\\n' ''\"'\"'/mnt/data/sulla/provider-clis/antigravity/1.6.2'\"'\"'' ''\"'\"'owned-fixture'\"'\"''`], { encoding: 'utf8' });
    const wrapperStart = script.indexOf("cat <<'SULLA_AGY_WRAPPER'");
    const wrapperEnd = script.indexOf('\nSULLA_AGY_WRAPPER');
    const wrapperBody = script.slice(script.indexOf('\n', wrapperStart) + 1, wrapperEnd);
    const wrapperSyntax = spawnSync('sh', ['-n'], { input: `${ wrapperHeader.stdout }${ wrapperBody }\n`, encoding: 'utf8' });
    expect(wrapperSyntax.status).toBe(0);
  });

  it('installs confirmed antigravity release inside the cache lease, clears status cache, and validates manifest fields', async() => {
    let inFence = false;
    const publishedInFence: boolean[] = [];
    mocks.fenceRun.mockImplementation(async(operation: () => Promise<unknown>) => {
      inFence = true;
      try { return await operation() } finally { inFence = false }
    });
    mocks.set.mockImplementation(async() => { publishedInFence.push(inFence) });
    mocks.get.mockResolvedValue({ codex: '0.162.1' });
    mocks.run.mockResolvedValue({ exitCode: 0, stdout: 'ok', stderr: '' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => manifestBody }));

    await withConfirmedCliUpdate(() => installConfirmedProviderCli('antigravity', '1.6.2'));
    expect(mocks.fenceRun).toHaveBeenCalledTimes(1);
    expect(publishedInFence).toEqual([true]);
    expect(mocks.set).toHaveBeenCalledWith('approvedProviderCliVersions', { codex: '0.162.1', antigravity: '1.6.2' }, 'json');
    expect(mocks.clearAntigravityStatus).toHaveBeenCalledTimes(1);

    // Rejects invalid download host
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => ({ ...manifestBody, url: 'https://evil.example/agy.tar.gz' }) }));
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('antigravity', '1.6.2'))).rejects.toThrow('invalid CLI release');

    // Rejects invalid sha512
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => ({ ...manifestBody, sha512: 'not-a-hash' }) }));
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('antigravity', '1.6.2'))).rejects.toThrow('invalid CLI release');

    // Rejects changed version
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => ({ ...manifestBody, version: '1.6.3' }) }));
    await expect(withConfirmedCliUpdate(() => installConfirmedProviderCli('antigravity', '1.6.2'))).rejects.toThrow('release changed');

    // Wraps guest failure stage with Google Antigravity display name
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => manifestBody }));
    mocks.run.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'SULLA_CLI_UPDATE_FAILURE:dependency-audit\n' });
    const failure = await withConfirmedCliUpdate(() => installConfirmedProviderCli('antigravity', '1.6.2')).catch(error => error);
    expect(failure).toBeInstanceOf(ProviderCliUpdateError);
    expect(failure.message).toContain('Google Antigravity CLI update stopped while auditing the locked dependency graph.');
  });
});
