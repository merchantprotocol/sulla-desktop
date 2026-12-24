// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { GUEST_AGENT_WORKSPACES_ROOT } from '@pkg/agent/services/GuestRuntimeTransport';
import { SHARED_PACKAGE_STORE_VOLUME, SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import { WorkspaceIsolationPolicy } from '@pkg/agent/services/workspaces/WorkspaceIsolationPolicy';

// A sandboxed agent's container is named `sulla-agent-<job>-<n>`, labelled workload=agent, and lives under
// GUEST_AGENT_WORKSPACES_ROOT; its cleanup paths select exactly those (AgentContainerLauncher).
const REPOS = ['acme/widgets', 'sulla-agent/x', 'acme/sulla-agent-1', 'Acme/Widgets.git', 'agents/agents', 'a/b-c'];

describe('shared workspaces cannot collide with a sandboxed agent container (W8)', () => {
  // Story: Turning on shared workspaces never lets agent cleanup delete a shared repo workspace, or the reverse
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (W8 no collisions with sandboxed containers)
  // Catches: a shared container/volume/lock/worktree matching per-agent prune patterns or paths
  it.each(REPOS)('keeps %s out of every per-agent name, label and path', repo => {
    const layout = SharedWorkspaceLayout.forRepo(repo);
    expect(layout.containerName.startsWith('sulla-agent-')).toBe(false);
    expect(layout.labels()['com.sulla.workload']).not.toBe('agent');
    expect(SHARED_PACKAGE_STORE_VOLUME.startsWith('sulla-agent-')).toBe(false);
    const files = [layout.root, layout.checkoutPath, layout.worktreesDir, layout.readOnlyWorktreesDir, layout.ensureLock, layout.gitLock,
      layout.leaseLock, layout.packagesLock, layout.packagesGateLock, layout.installMarker, layout.worktreePath('main'), layout.leasePath('main')];
    for (const file of files) {
      expect(file.startsWith(`${ GUEST_AGENT_WORKSPACES_ROOT }/`)).toBe(false);
      expect(file.startsWith(layout.root)).toBe(true);
    }
  });

  // Story: Two different repos never share a workspace, container or lock
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (one container per repo)
  // Catches: owner/name pairs mapping to the same slug, and branches 'feature/a' vs 'feature-a' sharing one worktree
  it('gives different repos and different branches different names', () => {
    const slugs = new Set(['a/b-c', 'a-b/c', 'a/b', 'a/b.c'].map(repo => SharedWorkspaceLayout.forRepo(repo).slug));
    expect(slugs.size).toBe(4);
    const layout = SharedWorkspaceLayout.forRepo('acme/widgets');
    expect(layout.worktreePath('feature/a')).not.toBe(layout.worktreePath('feature-a'));
    expect(layout.leasePath('feature/a')).not.toBe(layout.leasePath('feature-a'));
  });
});

describe('Run sandboxed decides where an agent runs', () => {
  // Story: "Run sandboxed" on the agent keeps it in its own container; a single spawn can override either way; default is shared
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md (Change 1, 9:08 PM)
  // Catches: the spawn override being ignored, or the default flipping away from shared
  it.each([
    [{}, 'shared'],
    [{ definitionRunSandboxed: false }, 'shared'],
    [{ definitionRunSandboxed: true }, 'sandboxed'],
    [{ definitionRunSandboxed: true, launchOverride: false }, 'shared'],
    [{ definitionRunSandboxed: false, launchOverride: true }, 'sandboxed'],
    [{ definitionRunSandboxed: true, launchOverride: null }, 'sandboxed'],
    [{ launchOverride: true }, 'sandboxed'],
  ] as const)('%j -> %s', (inputs, expected) => {
    expect(new WorkspaceIsolationPolicy().resolve(inputs)).toBe(expected);
  });
});
