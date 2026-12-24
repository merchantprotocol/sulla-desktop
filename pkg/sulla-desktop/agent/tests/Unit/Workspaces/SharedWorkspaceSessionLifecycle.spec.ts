// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { EnsuredAgentImageProvider, SharedWorkspaceImageUnsupportedError } from '@pkg/agent/services/workspaces/EnsuredAgentImageProvider';
import { JobRegistryLiveness } from '@pkg/agent/services/workspaces/JobRegistryLiveness';
import { LaunchWorkspaceDecider } from '@pkg/agent/services/workspaces/LaunchWorkspaceDecider';
import { SharedWorkspaceContainerSpec, SharedWorkspaceResourceLimits } from '@pkg/agent/services/workspaces/SharedWorkspaceContainerSpec';
import { SharedWorkspaceLayout } from '@pkg/agent/services/workspaces/SharedWorkspaceLayout';
import { SharedWorkspaceSession, SharedWorkspaceSessionId } from '@pkg/agent/services/workspaces/SharedWorkspaceSession';
import { SharedWorkspaceSessionSweeper } from '@pkg/agent/services/workspaces/SharedWorkspaceSessionSweeper';
import { SharedWorkspaceSessionRelease, WorkspaceDetachPolicy } from '@pkg/agent/services/workspaces/WorkspaceDetachPolicy';

const layout = SharedWorkspaceLayout.forRepo('acme/widgets');

describe('JobRegistryLiveness', () => {
  // Story: one writer per branch: a dead holder frees the branch, a live or unknown one never loses it
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('treats queued/running/parked/lost as alive, finished or missing as dead, lookup errors as alive', async () => {
    const jobs: Record<string, any> = { j1: { tasks: [{ status: 'running' }, { status: 'completed' }, { status: 'parked' }, { status: 'lost' }, { status: 'weird' }] } };
    const probe = new JobRegistryLiveness(async id => jobs[id]);
    expect(await probe.isJobAlive('j1#0')).toBe(true);
    expect(await probe.isJobAlive('j1#1')).toBe(false);
    expect(await probe.isJobAlive('j1#2')).toBe(true);
    expect(await probe.isJobAlive('j1#3')).toBe(true);
    expect(await probe.isJobAlive('j1#4')).toBe(false);
    expect(await probe.isJobAlive('j1#9')).toBe(false);
    expect(await probe.isJobAlive('j1')).toBe(true);
    expect(await probe.isJobAlive('nope#0')).toBe(false);
    expect(await probe.isJobAlive('j1#x')).toBe(false);
    expect(await new JobRegistryLiveness(async () => { throw new Error('db down') }).isJobAlive('j1#1')).toBe(true);
  });
});

describe('WorkspaceDetachPolicy + SharedWorkspaceSessionRelease', () => {
  // Story: no lost work: parked or interrupted agents keep their worktree and lease; unknown reasons detach safely
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('keeps for parked/idle/switch/loss and for startup failure only when resuming; detaches otherwise', () => {
    const policy = new WorkspaceDetachPolicy();
    for (const reason of WorkspaceDetachPolicy.KEEP_REASONS) expect(policy.classify(reason)).toBe('keep');
    expect(policy.classify('lifecycle-startup-failed')).toBe('detach');
    expect(policy.classify('lifecycle-startup-failed', { recoverExistingWorkspace: true })).toBe('keep');
    expect(policy.classify('finished')).toBe('detach');
    expect(policy.classify(null)).toBe('detach');
  });

  // Story: no lost work: app quit or an interrupted run keeps the lease and worktree whatever the close reason says
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: an app shutdown detaching a writer's worktree and freeing its branch while the task is recovered next start
  it('keeps on service-dispose, runtime-shutdown-draining, any shutdown/quit reason and runtimeDraining', () => {
    const policy = new WorkspaceDetachPolicy();
    expect(policy.classify('service-dispose')).toBe('keep');
    expect(policy.classify('runtime-shutdown-draining')).toBe('keep');
    expect(policy.classify('app-quit')).toBe('keep');
    expect(policy.classify('finished', { runtimeDraining: true })).toBe('keep');
    expect(policy.classify('finished', { runtimeDraining: false })).toBe('detach');
  });

  // Story: no lost work: a kept worktree is reported, and the session home survives a failed detach
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('keep never detaches; detach reports kept work and removes the home only after detach succeeds', async () => {
    const session = SharedWorkspaceSession.for(layout, 'job1', 0);
    const kept = { jobId: 'job1#0', branch: 'feat/x', path: '/p', removed: false, localState: { branch: 'feat/x', path: '/p', unpushedCommits: 2, dirty: true, condition: 'inspected' } };
    const detach = vi.fn(async () => [kept] as any);
    const remove = vi.fn(async () => undefined);
    const release = new SharedWorkspaceSessionRelease({ policy: new WorkspaceDetachPolicy(), worktrees: { detach }, directories: { remove } });

    const parked = await release.release(session, 'delegated-task-parked');
    expect(parked.action).toBe('keep');
    expect(detach).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    const done = await release.release(session, 'finished');
    expect(done.summary).toContain('worktree feat/x kept: 2 unpushed, dirty');
    expect(remove).toHaveBeenCalledTimes(1);

    detach.mockRejectedValueOnce(new Error('git busy'));
    remove.mockClear();
    await expect(release.release(session, 'finished')).rejects.toThrow('git busy');
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('SharedWorkspaceSessionId', () => {
  // Story: one writer per branch: a leftover dir always maps back to the exact holder that owns it
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('round-trips session ids and rejects names that are not sessions', () => {
    const id = SharedWorkspaceSessionId.format('agent-job-123', 4);
    expect(SharedWorkspaceSessionId.parse(id)).toEqual({ jobId: 'agent-job-123', taskIndex: 4, holderId: 'agent-job-123#4' });
    expect(SharedWorkspaceSessionId.parse(`${ id }.jti_1`)?.holderId).toBe('agent-job-123#4');
    expect(SharedWorkspaceSessionId.parse('container-abc')).toBeNull();
    expect(() => SharedWorkspaceSessionId.format('bad.job', 0)).toThrow();
    expect(() => SharedWorkspaceSessionId.format('job', -1)).toThrow();
  });
});

describe('SharedWorkspaceSessionSweeper', () => {
  const dead = 'sulla-wss-deadjob-0';
  const alive = 'sulla-wss-livejob-1';
  function setup(liveness: (h: string) => Promise<boolean>) {
    const run = vi.fn(async (args: string[]) => {
      if (args.includes('sulla-wss-list')) {
        return [`secret\t${ dead }.jti1`, `secret\t${ alive }.jti2`, `session\t${ dead }`, `provider-files\t${ alive }.AbCd1234`, 'secret\tnot-a-session', 'session\tbad.name'].join('\n');
      }
      return '';
    });
    let t = 0;
    const sweeper = new SharedWorkspaceSessionSweeper({ guest: { run } as any, liveness: { isJobAlive: liveness }, now: () => t });
    return { run, sweeper, advance: (ms: number) => { t += ms } };
  }

  // Story: no lost work: the sweeper removes only dead sessions' leftovers, never a live one's
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('deletes only leftovers of dead holders and ignores unparseable names', async () => {
    const { run, sweeper } = setup(async holder => holder === 'livejob#1');
    expect(await sweeper.sweep(layout)).toBe(2);
    const removeCall = run.mock.calls.map(c => c[0]).find(a => a.includes('sulla-wss-sweep'))!;
    const tail = removeCall.slice(removeCall.indexOf('sulla-wss-sweep') + 4);
    expect(tail).toEqual(['secret', `${ dead }.jti1`, 'session', dead]);
  });

  // Story: no lost work: an unreachable liveness probe means nothing is deleted
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('treats a throwing probe as alive and removes nothing', async () => {
    const { run, sweeper } = setup(async () => { throw new Error('boom') });
    expect(await sweeper.sweep(layout)).toBe(0);
    expect(run.mock.calls.some(c => c[0].includes('sulla-wss-sweep'))).toBe(false);
  });

  // Story: W8 coexistence: joining a running workspace never pays for a sweep
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('fast-path ensure does not sweep on first call, sweeps after the interval, slow path always sweeps', async () => {
    const { run, sweeper, advance } = setup(async () => true);
    await sweeper.afterEnsure(layout, false);
    expect(run).not.toHaveBeenCalled();
    advance(60_000);
    await sweeper.afterEnsure(layout, false);
    expect(run).not.toHaveBeenCalled();
    advance(10 * 60_000);
    await sweeper.afterEnsure(layout, false);
    expect(run).toHaveBeenCalledTimes(1);
    await sweeper.afterEnsure(layout, true);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('EnsuredAgentImageProvider', () => {
  // Story: W8 coexistence: an image that cannot host shared sessions makes the launch fall back to sandboxed
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('accepts only an image labelled com.sulla.agent.shared-workspace=1', async () => {
    const ensure = async () => ({ image: 'sulla-agent:test' });
    expect(await new EnsuredAgentImageProvider(ensure, { run: async () => '1\n' } as any).image()).toBe('sulla-agent:test');
    await expect(new EnsuredAgentImageProvider(ensure, { run: async () => '' } as any).image()).rejects.toBeInstanceOf(SharedWorkspaceImageUnsupportedError);
    await expect(new EnsuredAgentImageProvider(ensure, { run: async () => { throw new Error('no docker') } } as any).image()).rejects.toBeInstanceOf(SharedWorkspaceImageUnsupportedError);
    await expect(new EnsuredAgentImageProvider(async () => ({ image: ' ' }), { run: async () => '1' } as any).image()).rejects.toBeInstanceOf(SharedWorkspaceImageUnsupportedError);
  });
});

describe('LaunchWorkspaceDecider', () => {
  const norm = (l: string) => l;
  // Story: sandboxing stays: a definition that cannot be loaded never gets a shared workspace
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('falls back to sandboxed when the definition is missing or the lookup throws', async () => {
    const missing = new LaunchWorkspaceDecider({ findBySlug: async () => null }, undefined, norm);
    expect((await missing.decide({ kind: 'delegated', agentSlug: 'ghost', repo: 'acme/widgets' })).mode).toBe('sandboxed');
    const broken = new LaunchWorkspaceDecider({ findBySlug: async () => { throw new Error('db') } }, undefined, norm);
    expect((await broken.decide({ kind: 'delegated', agentSlug: 'x', repo: 'acme/widgets' })).mode).toBe('sandboxed');
  });

  // Story: sandboxing stays: per-launch sandboxed override and run location reach the policy
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('code definition with a repo is shared; sandboxed override or run_location vm forces sandboxed', async () => {
    const decider = new LaunchWorkspaceDecider({ findBySlug: async () => ({ slug: 'dev', config: { workspace: 'code' } }) as any }, undefined, norm);
    expect((await decider.decide({ kind: 'delegated', agentSlug: 'dev', repo: 'acme/widgets' })).mode).toBe('shared');
    expect((await decider.decide({ kind: 'delegated', agentSlug: 'dev', repo: 'acme/widgets', sandboxed: true })).mode).toBe('sandboxed');
    expect((await decider.decide({ kind: 'delegated', agentSlug: 'dev', repo: 'acme/widgets', runLocation: 'vm' })).mode).toBe('none');
  });
});

describe('SharedWorkspaceContainerSpec', () => {
  // Story: sandboxing stays: workspace containers keep their identity labels and carry resource limits
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('adds limits and read-only parent binds, refuses identity-label overwrite and bad binds', () => {
    const spec = new SharedWorkspaceContainerSpec({ limits: new SharedWorkspaceResourceLimits({}) });
    const args = spec.args(layout, { binds: ['/a/b:/c/d:ro'] });
    expect(args).toEqual(expect.arrayContaining(['--memory', '12g', '--pids-limit', '8192', '--oom-score-adj', '500']));
    expect(args).not.toContain('--cpus');
    expect(args.filter(a => a.endsWith(':ro')).length).toBe(3);
    const identityKey = Object.keys(layout.labels())[0];
    expect(() => spec.args(layout, { egressLabels: { [identityKey]: 'x' } })).toThrow();
    expect(() => spec.args(layout, { binds: ['/a/../b:/c'] })).toThrow();
    expect(() => spec.args(layout, { binds: ['rel:/c'] })).toThrow();
    expect(() => spec.args(layout, { egressEnv: { 'BAD NAME': 'x' } })).toThrow();
  });

  // Story: sandboxing stays: invalid machine overrides fall back to safe defaults
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('applies valid limit overrides and ignores invalid ones', () => {
    expect(new SharedWorkspaceResourceLimits({ SULLA_WORKSPACE_MEMORY: '8G', SULLA_WORKSPACE_CPUS: '4', SULLA_WORKSPACE_PIDS: '1024' }).resolve())
      .toMatchObject({ memory: '8g', cpus: '4', pidsLimit: 1024 });
    expect(new SharedWorkspaceResourceLimits({ SULLA_WORKSPACE_MEMORY: 'lots', SULLA_WORKSPACE_CPUS: '0', SULLA_WORKSPACE_PIDS: '5' }).resolve())
      .toMatchObject({ memory: '12g', cpus: null, pidsLimit: 8192 });
  });
});
