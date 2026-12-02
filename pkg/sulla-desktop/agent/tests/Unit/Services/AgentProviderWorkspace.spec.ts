// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { AgentProviderWorkspaceResolver } from '../../../services/AgentProviderWorkspace';
import { GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT } from '../../../services/GuestRuntimeTransport';

describe('stable agent provider workspace aliases', () => {
  const resolver = new AgentProviderWorkspaceResolver();

  it('keeps concurrent same-agent sessions at one cwd while mounting separate private backing paths', () => {
    // risk: data isolation — two sessions writing the same relative file must not overwrite each other.
    const first = resolver.resolve('billing-helper', `${ GUEST_CONVERSATIONS_ROOT }/conversation-a/workspace`);
    const second = resolver.resolve('billing-helper', `${ GUEST_CONVERSATIONS_ROOT }/conversation-b/workspace`);

    expect(first.providerWorkspacePath).toBe(second.providerWorkspacePath);
    expect(first.storageWorkspacePath).not.toBe(second.storageWorkspacePath);
    expect(first.bindMount).toBe(`${ first.storageWorkspacePath }:${ first.providerWorkspacePath }:rw`);
    expect(second.bindMount).toBe(`${ second.storageWorkspacePath }:${ second.providerWorkspacePath }:rw`);
    expect(first.bindMount).not.toBe(second.bindMount);
  });

  it('uses the same provider-neutral alias for Claude and Codex and a separate alias for each agent', () => {
    // risk: cache reuse — provider and conversation identity must not perturb an agent's cwd.
    const claude = resolver.resolve('billing-helper', `${ GUEST_AGENT_WORKSPACES_ROOT }/claude-run`);
    const codex = resolver.resolve('billing-helper', `${ GUEST_AGENT_WORKSPACES_ROOT }/codex-run`);
    const other = resolver.resolve('calendar-helper', `${ GUEST_AGENT_WORKSPACES_ROOT }/other-run`);

    expect(claude.providerWorkspacePath).toBe(codex.providerWorkspacePath);
    expect(other.providerWorkspacePath).not.toBe(claude.providerWorkspacePath);
  });

  it('supports the default Sulla identity without making it share another agent workspace', () => {
    // risk: default-agent isolation — the built-in graph identity must have a deterministic, distinct alias.
    const builtIn = resolver.resolve('sulla-desktop', `${ GUEST_CONVERSATIONS_ROOT }/default-thread/workspace`);
    const custom = resolver.resolve('sulla', `${ GUEST_CONVERSATIONS_ROOT }/custom-thread/workspace`);

    expect(builtIn.providerWorkspacePath).toMatch(/^\/workspace\/sulla-agents\/[a-f0-9]{24}$/);
    expect(resolver.resolve('sulla-desktop', `${ GUEST_CONVERSATIONS_ROOT }/another-thread/workspace`).providerWorkspacePath)
      .toBe(builtIn.providerWorkspacePath);
    expect(custom.providerWorkspacePath).not.toBe(builtIn.providerWorkspacePath);
  });

  it('hashes path-like identities and rejects shared or out-of-root writable storage', () => {
    // risk: path traversal — untrusted identity text must never become a provider path component.
    const hostile = resolver.resolve('../../outside:rw', `${ GUEST_AGENT_WORKSPACES_ROOT }/job-1`);
    expect(hostile.providerWorkspacePath).toMatch(/^\/workspace\/sulla-agents\/[a-f0-9]{24}$/);
    expect(hostile.providerWorkspacePath).not.toContain('outside');
    expect(() => resolver.resolve('agent', '/mnt/worktrees')).toThrow('private guest workspace root');
    expect(() => resolver.resolve('agent', `${ GUEST_CONVERSATIONS_ROOT }/../shared`)).toThrow('private guest workspace root');
  });
});
