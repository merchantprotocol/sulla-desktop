// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GitCloneWorker } from '../../../../tools/github/git_clone';

const fakes = vi.hoisted(() => ({
  runCommand: vi.fn(),
  ensure: vi.fn(),
  broker: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../../../../tools/util/CommandRunner', () => ({ runCommand: fakes.runCommand }));
vi.mock('../../../../tools/github/gitBrokerTransport', () => ({ withGitHubBrokerRemote: fakes.broker }));
vi.mock('../../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

const CONTEXT = { v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'user', org_id: 'org', agent_id: 'agent', job_id: 'job', pod_id: 'pod', device_id: 'device', scopes: ['*'], iat: 1, exp: 9999999999, jti: 'jti', request_id: 'request' };

function worker(options: { container?: boolean; vault?: boolean; token?: string; cacheFails?: boolean } = {}): GitCloneWorker {
  fakes.ensure.mockImplementation(options.cacheFails ? async() => { throw new Error('mirror refresh unavailable'); } : async() => '/mnt/data/sulla/runtime/git-cache/acme/repo.git');
  fakes.broker.mockImplementation(async(_context: unknown, _remote: string, run: (url: string) => Promise<unknown>) => await run('http://host.sulla.internal:30135/one-use-secret/acme/repo.git'));
  return new GitCloneWorker({
    runCommand: fakes.runCommand as any,
    mirrorCache: { ensure: fakes.ensure },
    isContainerBound: () => options.container === true,
    usesVaultAuthority: () => options.vault !== false,
    getIntegrationToken: async() => options.token,
    withBrokerRemote: fakes.broker as any,
    warn: fakes.warn,
  });
}

describe('GitCloneWorker shared mirror', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakes.runCommand.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('uses the VM mirror with --reference-if-able and keeps the broker URL out of origin', async() => {
    // risk: repeated VM clones re-download repository objects or persist a one-use broker URL.
    const tool = worker();
    tool.executionContext = CONTEXT as any;
    const result = await (tool as any)._validatedCall({ owner: 'acme', repo: 'repo', absolutePath: '/workspace/repo', branch: 'main', depth: 1, filter: 'blob:none' });

    expect(result.successBoolean).toBe(true);
    const cloneCommand = fakes.runCommand.mock.calls[1][0] as string;
    expect(cloneCommand).toContain("--reference-if-able '/mnt/data/sulla/runtime/git-cache/acme/repo.git'");
    expect(cloneCommand).toContain('--depth 1');
    expect(cloneCommand).toContain('--filter=blob:none');
    expect(cloneCommand).not.toContain('one-use-secret');
    expect(fakes.runCommand.mock.calls[1][2].stdin).toContain('one-use-secret');
    expect(fakes.runCommand.mock.calls[2][0]).toContain('remote set-url origin');
    expect(fakes.runCommand.mock.calls[2][0]).toContain('https://github.com/acme/repo.git');
    expect(fakes.runCommand.mock.calls[2][0]).not.toContain('one-use-secret');
    expect(result.responseString).toContain('Git cache used');
  });

  it('selects the read-only container mount when git runs inside an agent container', async() => {
    // risk: an in-container clone points at the VM-only path and silently misses the mounted mirror.
    const tool = worker({ container: true });
    tool.executionContext = CONTEXT as any;
    await (tool as any)._validatedCall({ owner: 'acme', repo: 'repo', absolutePath: '/workspace/repo' });

    expect(fakes.runCommand.mock.calls[1][0]).toContain("--reference-if-able '/opt/sulla/git-cache/acme/repo.git'");
  });

  it('continues with a normal clone when mirror ensure fails', async() => {
    // risk: a cache network or disk failure prevents a user-requested clone that could succeed normally.
    const tool = worker({ cacheFails: true });
    tool.executionContext = CONTEXT as any;
    const result = await (tool as any)._validatedCall({ owner: 'acme', repo: 'repo', absolutePath: '/workspace/repo' });

    expect(result.successBoolean).toBe(true);
    expect(fakes.runCommand.mock.calls[0][0]).not.toContain('--reference-if-able');
    expect(fakes.warn).toHaveBeenCalledWith(expect.stringContaining('continuing without cache'));
    expect(result.responseString).toContain('Git cache not used (ensure failed)');
  });

  it('keeps the integration PAT out of every command argument', async() => {
    // risk: GitHub credentials leak through process arguments, command tracing, or clone error output.
    const token = 'synthetic-github-token-not-for-logs';
    const tool = worker({ vault: false, token, cacheFails: true });
    const result = await (tool as any)._validatedCall({ owner: 'acme', repo: 'repo', absolutePath: '/workspace/repo' });

    expect(result.successBoolean).toBe(true);
    const commandArguments = fakes.runCommand.mock.calls.flatMap(([command, args]) => [String(command), ...(args as string[])]).join('\n');
    expect(commandArguments).not.toContain(token);
    expect(fakes.runCommand.mock.calls[0][2].stdin).toBe(token);
    expect(commandArguments).toContain('SULLA_GIT_TOKEN_FILE');
  });

  it('preserves blobless clone support and rejects unsupported filters before starting work', async() => {
    // risk: an unsupported filter silently changes a clone's depth or causes unexpected network transfer.
    const tool = worker();
    tool.executionContext = CONTEXT as any;
    const supported = await (tool as any)._validatedCall({ owner: 'acme', repo: 'repo', absolutePath: '/workspace/repo', filter: 'blob:none' });
    expect(supported.successBoolean).toBe(true);
    expect(fakes.runCommand.mock.calls[1][0]).toContain('--filter=blob:none');

    const before = fakes.ensure.mock.calls.length;
    const unsupported = await (tool as any)._validatedCall({ owner: 'acme', repo: 'repo', absolutePath: '/workspace/repo', filter: 'tree:0' });
    expect(unsupported.successBoolean).toBe(false);
    expect(fakes.ensure).toHaveBeenCalledTimes(before);
  });
});
