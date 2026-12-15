// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { AgentWorkspaceSaveSandbox, type AgentWorkspaceSaveShellPort } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveSandbox';
import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from '@pkg/agent/services/gitCache/GitCachePaths';

const REPO = { upperDir: '/var/lib/docker/overlay2/abc/diff', image: 'agent:latest', containerPath: '/workspace/app', owner: '1000:1000' };

function mounts(args: string[]): string[] {
  return args.flatMap((value, index) => args[index - 1] === '--mount' ? [value] : []);
}

describe('AgentWorkspaceSaveSandbox Git mirror visibility', () => {
  // risk: data accuracy — git status/read-tree must see alternates before the saved workspace can be removed.
  it('bind-mounts the VM mirror cache at the container cache path read-only', async() => {
    const calls: string[][] = [];
    const shell: AgentWorkspaceSaveShellPort = { run: async(args) => { calls.push(args); return '' } };
    const sandbox = new AgentWorkspaceSaveSandbox(shell, 10_000, 'spec-save');

    await sandbox.commit(REPO, 'refs/heads/sulla/wip/test', 'save', 15, 1024);

    const dockerArgv = calls.find(args => args[0] === 'docker')!;
    expect(mounts(dockerArgv)).toContain(`type=bind,src=${ VM_GIT_CACHE_ROOT },dst=${ CONTAINER_GIT_CACHE_ROOT },readonly`);
  });

  // risk: availability — Docker must not reject a sandbox because an older VM has no cache directory.
  it('omits the cache mount when the VM-side cache root is absent', async() => {
    const calls: string[][] = [];
    const shell: AgentWorkspaceSaveShellPort = {
      run: async(args) => {
        calls.push(args);
        if (args[0] === 'sh') throw new Error('not found');
        return '';
      },
    };
    const sandbox = new AgentWorkspaceSaveSandbox(shell, 10_000, 'spec-save');

    await sandbox.commit(REPO, 'refs/heads/sulla/wip/test', 'save', 15, 1024);

    const dockerArgs = calls.find(args => args[0] === 'docker')!;
    expect(mounts(dockerArgs)).toEqual([`type=bind,src=${ REPO.upperDir },dst=/upper`]);
  });
});
