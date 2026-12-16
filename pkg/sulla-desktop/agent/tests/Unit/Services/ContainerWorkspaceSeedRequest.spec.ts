// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ContainerWorkspaceSeedRequest } from '../../../services/ContainerWorkspaceSeedRequest';

import type { AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';

const liveCaller: AgentContainerRuntimeBinding = {
  podId: 'sulla-agent-caller-0-abcdef12', subject: 'owner', jobId: 'caller', deviceId: 'device', workspacePath: '/workspace',
};

describe('container workspace seed request at spawn time', () => {
  it('accepts a checkout inside a live calling container', () => {
    // risk: availability — a valid seed request from a real caller must still launch
    expect(new ContainerWorkspaceSeedRequest(() => liveCaller).problem('/workspace/sulla-desktop')).toBeUndefined();
    expect(new ContainerWorkspaceSeedRequest(() => undefined).problem(undefined)).toBeUndefined();
  });

  it.each([['empty string', ''], ['null', null]])('treats a %s workspacePath as omitted (no seed)', (_kind, workspacePath) => {
    // risk: availability — a caller sending "" or null for "no seed" was refused instead of launching an unseeded worker
    const request = new ContainerWorkspaceSeedRequest(() => undefined);
    expect(request.omitted(workspacePath)).toBe(true);
    expect(request.problem(workspacePath)).toBeUndefined();
    expect(request.omitted('  ')).toBe(false);
  });

  it.each(['/mnt/worktrees', '/mnt/worktrees/sulla-desktop-feature', '/mnt/worktrees/../worktrees/repo'])(
    'refuses VM worktree path %s before any container is created', workspacePath => {
      // risk: storage leak — a seed that can never be staged used to leave a Created container for 24 h
      expect(new ContainerWorkspaceSeedRequest(() => liveCaller).problem(workspacePath)).toMatch(/\/mnt\/worktrees/);
    });

  it.each([['relative', 'repo'], ['empty', '  '], ['newline', '/workspace/repo\nx'], ['non-string', 42]])(
    'refuses a %s workspacePath', (_kind, workspacePath) => {
      // risk: data accuracy — malformed paths must fail clearly instead of after container creation
      expect(new ContainerWorkspaceSeedRequest(() => liveCaller).problem(workspacePath)).toMatch(/absolute path/);
    });

  it('refuses a seed when the caller has no live container binding or only an inventory binding', () => {
    // risk: storage leak — a host or recovered caller cannot supply a verified seed, so no container may be created for it
    expect(new ContainerWorkspaceSeedRequest(() => undefined).problem('/workspace/repo')).toMatch(/live calling agent container/);
    expect(new ContainerWorkspaceSeedRequest(() => ({ ...liveCaller, origin: 'inventory' })).problem('/workspace/repo'))
      .toMatch(/live calling agent container/);
  });
});
