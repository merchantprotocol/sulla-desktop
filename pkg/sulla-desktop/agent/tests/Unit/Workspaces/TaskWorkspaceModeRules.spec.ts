// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { LegacyTaskWorkspaceMode } from '@pkg/agent/services/workspaces/LegacyTaskWorkspaceMode';
import { SharedWorkspaceSessionBusyError } from '@pkg/agent/services/workspaces/SharedWorkspaceErrors';
import { SharedWorkspaceHolderEvidence } from '@pkg/agent/services/workspaces/SharedWorkspaceHolderEvidence';
import { SharedWorkspaceLiveSessions } from '@pkg/agent/services/workspaces/SharedWorkspaceLiveSessions';
import { TaskWorkspacePin } from '@pkg/agent/services/workspaces/TaskWorkspacePin';

import type { WorkspaceNeedDecision } from '@pkg/agent/services/workspaces/WorkspaceNeedPolicy';

const mode = new LegacyTaskWorkspaceMode();

describe('LegacyTaskWorkspaceMode.resolve', () => {
  // Story: A task that already ran before shared workspaces shipped is never moved into a shared worktree on wake, so its unpushed work isn't abandoned
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (resume rules)
  // Catches: an unpinned task with history resolving undefined (re-decided) or shared
  it.each([
    ['recoverExistingWorkspace', { recoverExistingWorkspace: true }],
    ['containerPersistenceKey', { containerPersistenceKey: true }],
    ['priorAssistantTurn', { priorAssistantTurn: true }],
    ['jobRestartResumeCount > 0', { jobRestartResumeCount: 1 }],
    ['parked task', { task: { status: 'parked' } }],
    ['task with lastState', { task: { lastState: { x: 1 } } }],
    ['running task', { task: { status: 'running' } }],
    ['task with startedAt', { task: { startedAt: 5 } }],
  ])('unpinned task with history signal %s resolves sandboxed', (_name, evidence) => {
    expect(mode.resolve(undefined, evidence as any)).toBe('sandboxed');
  });

  // Story: A task keeps the workspace mode it first ran in for its whole life
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a stored pin overridden by history or lease evidence
  it('a stored pin always wins', () => {
    expect(mode.resolve('shared', { recoverExistingWorkspace: true })).toBe('shared');
    expect(mode.resolve('sandboxed', { sharedLeaseHeld: true })).toBe('sandboxed');
  });

  // Story: A task whose shared pin write failed still wakes in its shared worktree while its session holds the writer lease
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a held lease being ignored so the task wakes sandboxed and strands its worktree
  it('unpinned task whose session still holds the shared lease resolves shared', () => {
    expect(mode.resolve(undefined, { sharedLeaseHeld: true, task: { status: 'running' } })).toBe('shared');
  });

  // Story: A brand-new task may decide shared on its first launch
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a fresh task being forced sandboxed (or a fresh tab task counting its own startedAt/running as history)
  it('fresh queued task, no task record, and fresh tab task resolve undefined', () => {
    expect(mode.resolve(undefined, { task: { status: 'queued' } })).toBeUndefined();
    expect(mode.resolve(undefined, {})).toBeUndefined();
    expect(mode.resolve(undefined, { createdRunning: true, task: { status: 'running', startedAt: 123 } })).toBeUndefined();
    expect(mode.resolve(undefined, { jobRestartResumeCount: 0 })).toBeUndefined();
  });
});

describe('TaskWorkspacePin.pin retries', () => {
  function build(failures: number) {
    const writes: any[] = [];
    const pauses: number[] = [];
    const warns: string[] = [];
    let left = failures;
    const store = {
      async update(_j: string, _t: number, patch: any) {
        writes.push(patch);
        if (left-- > 0) throw new Error('db busy');
      },
    };
    const pin = new TaskWorkspacePin({ decide: async () => ({ mode: 'sandboxed', rule: 'r', reason: 'x' }) as any }, store, {
      pause: async (ms) => { pauses.push(ms) },
      warn:  (m) => { warns.push(m) },
    });
    return { pin, writes, pauses, warns };
  }
  const target = { jobId: 'j1', taskIndex: 0 };

  // Story: A shared task's pin is stored even if the first writes fail, so its wake stays in the shared worktree
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a single failed write leaving a shared task unpinned
  it('retries a failing shared pin write with 250/500ms backoff and succeeds without warning', async () => {
    const t = build(2);
    expect(await t.pin.pin(target, undefined, 'shared')).toBe('shared');
    expect(t.writes).toHaveLength(3);
    expect(t.pauses).toEqual([250, 500]);
    expect(t.warns).toHaveLength(0);
  });

  // Story: A launch never fails just because the pin could not be stored
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: pin() throwing, or warning more than once, after all retries fail
  it('after 3 failed shared writes it warns once and still returns shared (never throws)', async () => {
    const t = build(99);
    expect(await t.pin.pin(target, undefined, 'shared')).toBe('shared');
    expect(t.writes).toHaveLength(3);
    expect(t.warns).toHaveLength(1);
  });

  // Story: A sandboxed pin is written once (an unpinned task with history already resolves sandboxed)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: wasteful retry loops or throws on a sandboxed pin
  it('writes a sandboxed pin once, even when it fails, without throwing or warning', async () => {
    const ok = build(0);
    expect(await ok.pin.pin(target, undefined, 'sandboxed')).toBe('sandboxed');
    expect(ok.writes).toEqual([{ workspaceMode: 'sandboxed' }]);
    const bad = build(99);
    expect(await bad.pin.pin(target, undefined, undefined)).toBe('sandboxed');
    expect(bad.writes).toHaveLength(1);
    expect(bad.warns).toHaveLength(0);
  });

  // Story: A stored pin is never rewritten
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a resume overwriting the first lifecycle's mode
  it('returns the existing pin without writing', async () => {
    const t = build(0);
    expect(await t.pin.pin(target, { workspaceMode: 'shared' }, 'sandboxed')).toBe('shared');
    expect(t.writes).toHaveLength(0);
  });
});

describe('SharedWorkspaceHolderEvidence.holdsLease', () => {
  const shared: WorkspaceNeedDecision = { mode: 'shared', repo: 'acme/widgets', rule: 'code-with-repo' as any, reason: 'r' };
  const target = { jobId: 'job9', taskIndex: 2 };

  // Story: A task whose shared pin write failed is recognized by the writer lease its own session still holds
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: another job's lease, or a non-shared decision, counted as this task's evidence
  it('is true only when the lease on the shared decision is held by this task session', async () => {
    const holder = (id: string | undefined) => new SharedWorkspaceHolderEvidence({ leaseHolder: async () => id });
    expect(await holder('job9#2').holdsLease(shared, target)).toBe(true);
    expect(await holder('job9#3').holdsLease(shared, target)).toBe(false);
    expect(await holder(undefined).holdsLease(shared, target)).toBe(false);
    expect(await holder('job9#2').holdsLease({ mode: 'sandboxed', rule: 'r' as any, reason: 'x' }, target)).toBe(false);
    expect(await holder('job9#2').holdsLease(undefined, target)).toBe(false);
  });

  // Story: A failing lease read never blocks a wake
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: holdsLease throwing when the lease store errors
  it('treats a read failure as no evidence', async () => {
    const e = new SharedWorkspaceHolderEvidence({ leaseHolder: async () => { throw new Error('boom') } });
    await expect(e.holdsLease(shared, target)).resolves.toBe(false);
  });
});

describe('SharedWorkspaceLiveSessions', () => {
  // Story: One job task never has two live sessions in a shared workspace, so closing one can't pull the worktree from the other
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a duplicate claim being accepted
  it('rejects a second claim for the same holder with SharedWorkspaceSessionBusyError', () => {
    const live = new SharedWorkspaceLiveSessions();
    live.claim('j#0', 'sulla-ws-a--b');
    expect(() => live.claim('j#0', 'sulla-ws-a--b')).toThrow(SharedWorkspaceSessionBusyError);
    live.release('j#0');
    expect(() => live.claim('j#0', 'sulla-ws-a--b')).not.toThrow();
  });

  // Story: The stale-container recycler only touches a workspace container with no session in it
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a container reported idle while another task's session runs in it
  it('idle / idleExcept reflect which holders are in the container', () => {
    const live = new SharedWorkspaceLiveSessions();
    expect(live.idle('c1')).toBe(true);
    live.claim('a#0', 'c1');
    live.claim('b#0', 'c2');
    expect(live.idle('c1')).toBe(false);
    expect(live.idleExcept('c1', 'a#0')).toBe(true);
    expect(live.idleExcept('c1', 'b#0')).toBe(false);
    live.claim('c#0', 'c1');
    expect(live.idleExcept('c1', 'a#0')).toBe(false);
  });
});
