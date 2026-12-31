// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { SharedWorkspaceSessionBusyError } from '@pkg/agent/services/workspaces/SharedWorkspaceErrors';
import {
  SharedWorkspaceContainerCompatibility, SharedWorkspaceLaunch, type SharedWorkspaceEgressState,
} from '@pkg/agent/services/workspaces/SharedWorkspaceLaunch';
import { SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import { SharedWorkspaceLiveSessions } from '@pkg/agent/services/workspaces/SharedWorkspaceLiveSessions';

const CA_MOUNT = '/etc/sulla/ca.pem';
const SECRETS = '/run/secrets/sulla-ws';
const PFILES = '/run/sulla-provider-files-ws';

/** A guest whose `docker inspect --format` answers `label|ca|mounts` for the workspace container. */
function guest(label: string, ca: string, mounts: string[]) {
  return { run: vi.fn(async() => `${ label }|${ ca }|${ mounts.map(m => `${ m },`).join('') }`) };
}
const egress = (caPresent: boolean, enforced = true): SharedWorkspaceEgressState => ({ enforced, caPresent, caMountPath: CA_MOUNT });

describe('SharedWorkspaceContainerCompatibility.check', () => {
  // Story: Agents in a shared workspace never run with a trust setup that no longer matches the egress proxy
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (CA mismatch)
  // Catches: a workspace container created before/after the proxy CA changed being reused as if fit
  it('flags a CA mismatch as a problem and stale', async() => {
    const absentButPresentNow = await new SharedWorkspaceContainerCompatibility(guest('1', '', [SECRETS, PFILES])).check('c', egress(true));
    expect(absentButPresentNow).toMatchObject({ stale: true, caBehind: true });
    expect(absentButPresentNow.problem).toBeTruthy();
    const presentButGoneNow = await new SharedWorkspaceContainerCompatibility(guest('1', 'present', [SECRETS, PFILES, CA_MOUNT])).check('c', egress(false));
    expect(presentButGoneNow.stale).toBe(true);
    expect(presentButGoneNow.problem).toBeTruthy();
    expect(presentButGoneNow.caBehind).toBeUndefined();
  });

  // Story: A workspace container labelled CA-present but missing the CA mount is refused (its trust env would point at nothing)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: label alone being trusted
  it('refuses a CA label without the CA mount', async() => {
    const fit = await new SharedWorkspaceContainerCompatibility(guest('1', 'present', [SECRETS, PFILES])).check('c', egress(true));
    expect(fit.problem).toBeTruthy();
    expect(fit.stale).toBe(true);
  });

  // Story: A matching, labelled workspace container hosts sessions
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a healthy container being refused (every launch falling back to sandboxed)
  it('accepts a matching container, and one with egress not enforced', async() => {
    expect((await new SharedWorkspaceContainerCompatibility(guest('1', 'present', [SECRETS, PFILES, CA_MOUNT])).check('c', egress(true))).problem).toBeNull();
    expect((await new SharedWorkspaceContainerCompatibility(guest('1', '', [SECRETS, PFILES])).check('c', egress(false, false))).problem).toBeNull();
  });

  // Story: A container that cannot host sessions (old image, no session binds) is never joined
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: sessions started in a container without their secret/provider-file binds
  it('refuses an unlabelled image or missing session parent binds', async() => {
    expect((await new SharedWorkspaceContainerCompatibility(guest('', '', [SECRETS, PFILES])).check('c')).problem).toBeTruthy();
    expect((await new SharedWorkspaceContainerCompatibility(guest('1', '', [SECRETS])).check('c')).problem).toBeTruthy();
  });
});

describe('SharedWorkspaceLaunch.join', () => {
  const layout = SharedWorkspaceLayout.forRepo('acme/widgets');
  const decision = { mode: 'shared' as const, repo: 'acme/widgets', rule: 'code-with-repo' as any, reason: 'r' };
  const workspace = { repo: layout.repo, containerName: layout.containerName, checkoutPath: layout.root, storeVolume: 'v' };

  function build(fitnessGuest: ReturnType<typeof guest>, live = new SharedWorkspaceLiveSessions()) {
    const attach = vi.fn(async(_w: unknown, branch: string) => ({ workspace, branch, path: `${ layout.root }/wt/${ branch }`, readOnly: false }));
    const detach = vi.fn(async() => undefined);
    const recycleContainer = vi.fn(async() => undefined);
    const launch = new SharedWorkspaceLaunch({
      services: {
        gate: { isResetting: () => false }, registry: { ensure: async() => workspace, recycleContainer },
        worktrees: { attach, detach, localState: async() => ({ branch: 'b', path: 'p', unpushedCommits: 0, dirty: false, condition: 'inspected' }) },
        store: { environment: () => ({}), prepareSharedSessionAccess: async() => {} },
      } as any,
      labelledImage: { image: async() => 'img' },
      guest: fitnessGuest,
      identity: { identity: async() => ({ uid: 1, gid: 1 }) } as any,
      directories: { prepare: async() => ({ homeIsNew: true, identity: { uid: 10_000, gid: 1000 } }) } as any,
      release: { release: async() => ({ action: 'keep', reports: [], summary: 's' }) } as any,
      live,
    });
    return { launch, attach, detach, recycleContainer, live };
  }
  const request = (extra: object = {}) => ({ jobId: 'job1', taskIndex: 0, provider: 'codex', decision, kind: 'delegated', egress: egress(true), ...extra });

  // Story: A resumed task can rejoin its worktree while other agents keep a CA-behind workspace busy, but a fresh launch falls back instead
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (caBehind on resume only while another holder keeps it busy)
  // Catches: a resume failing forever while the container is busy, or a fresh launch silently joining a stale container
  it('caBehind: resume joins only while another holder keeps the container busy', async() => {
    const stale = () => guest('1', '', [SECRETS, PFILES]);

    const busyLive = new SharedWorkspaceLiveSessions();
    busyLive.claim('other#0', layout.containerName);
    const busyResume = await build(stale(), busyLive).launch.join(request({ recoverExistingWorkspace: true }));
    expect(busyResume.kind).toBe('joined');

    const busyFresh = await build(stale(), (() => { const l = new SharedWorkspaceLiveSessions(); l.claim('other#0', layout.containerName); return l })()).launch.join(request());
    expect(busyFresh.kind).toBe('sandboxed');

    const idleResume = await build(stale()).launch.join(request({ recoverExistingWorkspace: true }));
    expect(idleResume.kind).toBe('sandboxed');
  });

  // Story: A task never has two live sessions in one worktree, and a failed join frees its claim
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a duplicate session accepted, or a sandboxed fallback leaking the holder claim so the retry is refused forever
  it('refuses a duplicate live session, and releases the claim when the join falls back', async() => {
    const ok = guest('1', 'present', [SECRETS, PFILES, CA_MOUNT]);
    const first = build(ok);
    expect((await first.launch.join(request())).kind).toBe('joined');
    await expect(first.launch.join(request())).rejects.toBeInstanceOf(SharedWorkspaceSessionBusyError);

    const unfit = build(guest('', '', []));
    expect((await unfit.launch.join(request())).kind).toBe('sandboxed');
    expect(unfit.live.idle(layout.containerName)).toBe(true);
  });

  // Story: Shared workspaces keep today's sandbox for work they can't host (pinned CLIs, seeds, antigravity)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces W8 coexistence
  // Catches: an ineligible launch joining a shared container
  it('ineligible launches run sandboxed without touching the workspace', async() => {
    const t = build(guest('1', 'present', [SECRETS, PFILES, CA_MOUNT]));
    for (const extra of [{ provider: 'antigravity' }, { pinnedClis: 1 }, { workspacePath: '/x' }, { kind: 'standalone' }, { profile: 'subconscious-writer' }]) {
      expect((await t.launch.join(request(extra))).kind).toBe('sandboxed');
    }
    expect(t.attach).not.toHaveBeenCalled();
  });
});
