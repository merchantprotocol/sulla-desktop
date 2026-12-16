// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {} }));

import type { AgentWorkspaceDirectoryListing, AgentWorkspaceTaskThreadRow } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { AgentWorkspaceOwnershipResolver } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { PersistenceKeyHasher } from '@pkg/main/agentContainerPrune/AgentWorkspacePersistenceKeyHasher';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { GuestDirectoryJanitor, GuestScriptRunner } from '@pkg/main/vmStorageRetention/GuestShellScripts';
import {
  ConversationLeftoverOwnership,
  GuestVmLeftoverInspector,
  UntrackedLeftoverOwnership,
  VmLeftoverFolderSweepTask,
  VM_LEFTOVER_CONVERSATIONS_ROOT,
  VM_LEFTOVER_SCRATCH_ROOT,
  VM_LEFTOVER_WORKTREES_ROOT,
} from '@pkg/main/vmStorageRetention/VmLeftoverFolderSweepTask';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import type { VmGuestCommandPort } from '@pkg/main/vmStorageRetention/VmStorageRetentionTypes';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

type GuestVerdict = 'idle' | 'fresh' | 'mounted' | 'open-by-process';
interface FakeFolder { type: 'd' | 'l' | 'f'; verdict: GuestVerdict; bytes: number }

/**
 * Fake VM: answers the janitor's list/delete scripts and the leftover inspect
 * script by name, from an in-memory tree. Real deletes remove the folder.
 */
class FakeGuest implements VmGuestCommandPort {
  readonly roots = new Map<string, Map<string, FakeFolder>>();
  readonly deleteCalls: { root: string; dry: boolean; paths: string[] }[] = [];
  readonly calls: string[] = [];

  folder(root: string, name: string, folder: Partial<FakeFolder> = {}): this {
    if (!this.roots.has(root)) this.roots.set(root, new Map());
    this.roots.get(root)!.set(name, { type: 'd', verdict: 'idle', bytes: 1_000, ...folder });
    return this;
  }

  exists(root: string, name: string): boolean {
    return this.roots.get(root)?.has(name) ?? false;
  }

  async run(args: string[]): Promise<string> {
    const [, , , name, ...rest] = args;
    this.calls.push(name);
    if (name === 'sulla-vm-retention-list') return this.list(rest[0]);
    if (name === 'sulla-vm-leftover-inspect') return this.inspect(rest[0], rest.slice(2));
    if (name === 'sulla-vm-retention-delete') return this.delete(rest[0], rest[1] === '1', rest.slice(2));
    throw new Error(`unexpected guest script ${ name }`);
  }

  private list(root: string): string {
    const folders = this.roots.get(root);
    if (!folders) return '#absent\n';
    return [...folders].map(([name, folder]) => `${ folder.type }\t${ (NOW - DAY_MS) / 1_000 }\t${ name }`).join('\n');
  }

  private inspect(root: string, names: string[]): string {
    const folders = this.roots.get(root);
    if (!folders) return '';
    const lines = ['#root-ok'];
    for (const name of names) {
      const folder = folders.get(name);
      if (!folder) lines.push(`keep not-directory ${ name }`);
      else if (folder.type === 'l') lines.push(`keep symlink ${ name }`);
      else if (folder.verdict === 'idle') lines.push(`idle - ${ name }`);
      else lines.push(`keep ${ folder.verdict } ${ name }`);
    }
    return lines.join('\n');
  }

  private delete(root: string, dry: boolean, paths: string[]): string {
    this.deleteCalls.push({ root, dry, paths });
    const folders = this.roots.get(root)!;
    return paths.map((full) => {
      const name = full.slice(root.length + 1);
      const folder = folders.get(name);
      if (!folder) return `skip missing ${ full }`;
      if (folder.type === 'l') return `skip symlink ${ full }`;
      if (!dry) folders.delete(name);
      return `ok ${ folder.bytes } ${ full }`;
    }).join('\n');
  }
}

/** Fake agent job registry (agent_job_tasks joined to agent_jobs). */
class FakeTaskThreads {
  constructor(readonly rows: AgentWorkspaceTaskThreadRow[] = []) {}
  async taskThreads(): Promise<AgentWorkspaceTaskThreadRow[]> { return this.rows }
  async existingJobIds(jobIds: string[]): Promise<Set<string>> { return new Set(jobIds.filter(id => this.rows.some(row => row.jobId === id))) }
}

const hasher = new PersistenceKeyHasher();

function sweep(guest: FakeGuest, threads = new FakeTaskThreads(), logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }) {
  const listings = {
    list: async(): Promise<AgentWorkspaceDirectoryListing[]> => [...(guest.roots.get(VM_LEFTOVER_CONVERSATIONS_ROOT) ?? new Map()).keys()].map(hash => ({
      hash, newestShallowMtimeMs: NOW - 3 * DAY_MS, legacyRepoPresent: false, unsafe: false, gitState: null,
    })),
  };
  const conversations = new ConversationLeftoverOwnership(
    listings,
    { listWorkspaceReferences: async() => [] },
    new AgentWorkspaceOwnershipResolver(threads, hasher),
    new AgentWorkspaceRetentionPolicy(),
    () => NOW,
  );
  const scripts = new GuestScriptRunner(guest);
  const task = new VmLeftoverFolderSweepTask({
    janitor:   new GuestDirectoryJanitor(scripts),
    inspector: new GuestVmLeftoverInspector(scripts),
    logger,
    roots:     [
      { label: 'chat-runtimes', path: VM_LEFTOVER_CONVERSATIONS_ROOT, reserved: [], ownership: conversations },
      { label: 'worktrees', path: VM_LEFTOVER_WORKTREES_ROOT, reserved: ['_scratch', '_secrets', '_tools'], ownership: new UntrackedLeftoverOwnership() },
      { label: 'scratch', path: VM_LEFTOVER_SCRATCH_ROOT, reserved: [], ownership: new UntrackedLeftoverOwnership() },
    ],
  });
  return { task, logger };
}

function context(overrides: Partial<{ dryRun: boolean; settings: VmStorageMaintenanceSettings }> = {}) {
  return { dryRun: false, settings: VmStorageMaintenanceSettings.defaults(), freedSoFarBytes: 0, manual: false, ...overrides };
}

function finishedJobRow(threadId: string, overrides: Partial<AgentWorkspaceTaskThreadRow> = {}): AgentWorkspaceTaskThreadRow {
  return { threadId, jobId: `job-${ threadId }`, taskIndex: 0, taskStatus: 'completed', jobStatus: 'completed', finishedAtMs: NOW - 3 * DAY_MS, visibility: 'hidden', ...overrides };
}

describe('VmLeftoverFolderSweepTask (S3 hourly VM leftover sweep)', () => {
  // risk: irreversible delete — only proven-idle, unmounted, unused folders go, and each is logged with path and bytes.
  it('removes an idle, unmounted worktree and scratch folder and logs path and bytes', async() => {
    const guest = new FakeGuest()
      .folder(VM_LEFTOVER_WORKTREES_ROOT, 'sulla-desktop-old-branch', { bytes: 4_096 })
      .folder(VM_LEFTOVER_SCRATCH_ROOT, 'tmp-build', { bytes: 1_024 });
    const { task, logger } = sweep(guest);

    const receipt = await task.run(context());

    expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, 'sulla-desktop-old-branch')).toBe(false);
    expect(guest.exists(VM_LEFTOVER_SCRATCH_ROOT, 'tmp-build')).toBe(false);
    expect(receipt).toMatchObject({ status: 'completed', bytesFreed: 5_120 });
    expect(logger.info).toHaveBeenCalledWith(`[vm-leftovers] Removed ${ VM_LEFTOVER_WORKTREES_ROOT }/sulla-desktop-old-branch bytes=4096`);
    expect(logger.info).toHaveBeenCalledWith(`[vm-leftovers] Removed ${ VM_LEFTOVER_SCRATCH_ROOT }/tmp-build bytes=1024`);
  });

  // risk: data loss — a folder changed within storage.vmLeftovers.minIdleMinutes is still being worked in.
  it('keeps a folder with a recent change', async() => {
    const guest = new FakeGuest().folder(VM_LEFTOVER_WORKTREES_ROOT, 'active-work', { verdict: 'fresh' });
    const receipt = await sweep(guest).task.run(context());

    expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, 'active-work')).toBe(true);
    expect(guest.deleteCalls).toEqual([]);
    expect(receipt.notes).toContain('worktrees-kept-fresh:1');
  });

  // risk: breaking a container — anything a container (any state) mounts is never deleted.
  it('keeps a folder a container mounts and one a process has open', async() => {
    const guest = new FakeGuest()
      .folder(VM_LEFTOVER_WORKTREES_ROOT, 'mounted-repo', { verdict: 'mounted' })
      .folder(VM_LEFTOVER_SCRATCH_ROOT, 'open-scratch', { verdict: 'open-by-process' });
    const receipt = await sweep(guest).task.run(context());

    expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, 'mounted-repo')).toBe(true);
    expect(guest.exists(VM_LEFTOVER_SCRATCH_ROOT, 'open-scratch')).toBe(true);
    expect(guest.deleteCalls).toEqual([]);
    expect(receipt.notes).toEqual(expect.arrayContaining(['worktrees-kept-mounted:1', 'scratch-kept-open-by-process:1']));
  });

  // risk: killing live agent work — a running job's chat runtime stays; a long-finished hidden job's goes.
  it('keeps a running job\'s chat runtime and removes a long-finished hidden job\'s', async() => {
    const running = hasher.hash('thread-running');
    const finished = hasher.hash('thread-finished');
    const orphanUnknown = hasher.hash('thread-nobody-knows');
    const guest = new FakeGuest()
      .folder(VM_LEFTOVER_CONVERSATIONS_ROOT, running)
      .folder(VM_LEFTOVER_CONVERSATIONS_ROOT, finished, { bytes: 2_048 })
      .folder(VM_LEFTOVER_CONVERSATIONS_ROOT, orphanUnknown);
    const threads = new FakeTaskThreads([
      finishedJobRow('thread-running', { taskStatus: 'running', jobStatus: 'running', finishedAtMs: null }),
      finishedJobRow('thread-finished'),
    ]);

    const receipt = await sweep(guest, threads).task.run(context());

    expect(guest.exists(VM_LEFTOVER_CONVERSATIONS_ROOT, running)).toBe(true);
    expect(guest.exists(VM_LEFTOVER_CONVERSATIONS_ROOT, orphanUnknown)).toBe(true);
    expect(guest.exists(VM_LEFTOVER_CONVERSATIONS_ROOT, finished)).toBe(false);
    expect(receipt.bytesFreed).toBe(2_048);
    expect(receipt.notes).toEqual(expect.arrayContaining(['chat-runtimes-kept-job-not-terminal:1', 'chat-runtimes-kept-owner-unknown:1']));
  });

  // risk: liveness unknown — a registry read failure keeps every chat runtime.
  it('keeps every chat runtime when the job registry cannot be read', async() => {
    const finished = hasher.hash('thread-finished');
    const guest = new FakeGuest().folder(VM_LEFTOVER_CONVERSATIONS_ROOT, finished);
    const threads = new FakeTaskThreads([finishedJobRow('thread-finished')]);
    threads.taskThreads = async() => { throw new Error('db down') };

    await sweep(guest, threads).task.run(context());

    expect(guest.exists(VM_LEFTOVER_CONVERSATIONS_ROOT, finished)).toBe(true);
    expect(guest.deleteCalls).toEqual([]);
  });

  // risk: following a link out of the sweep roots.
  it('never deletes a symlinked child', async() => {
    const guest = new FakeGuest().folder(VM_LEFTOVER_WORKTREES_ROOT, 'link-to-files', { type: 'l' });
    const receipt = await sweep(guest).task.run(context());

    expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, 'link-to-files')).toBe(true);
    expect(guest.deleteCalls).toEqual([]);
    expect(receipt.notes).toContain('worktrees-kept-symlink:1');
  });

  // risk: protected list — _secrets, _tools, _scratch and dot folders under /mnt/worktrees are never candidates.
  it('never deletes _secrets, _tools, _scratch or dot folders under /mnt/worktrees', async() => {
    const guest = new FakeGuest()
      .folder(VM_LEFTOVER_WORKTREES_ROOT, '_secrets')
      .folder(VM_LEFTOVER_WORKTREES_ROOT, '_tools')
      .folder(VM_LEFTOVER_WORKTREES_ROOT, '_scratch')
      .folder(VM_LEFTOVER_WORKTREES_ROOT, '.cache');
    const receipt = await sweep(guest).task.run(context());

    for (const name of ['_secrets', '_tools', '_scratch', '.cache']) expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, name)).toBe(true);
    expect(guest.deleteCalls).toEqual([]);
    expect(receipt.notes).toContain('worktrees-kept-protected-name:4');
  });

  // risk: the user's off switch — storage.maintenance.enabled=false deletes nothing and touches no guest.
  it('deletes nothing when storage.maintenance.enabled is false', async() => {
    const guest = new FakeGuest().folder(VM_LEFTOVER_WORKTREES_ROOT, 'old');
    const settings = VmStorageMaintenanceSettings.fromStored({ maintenanceEnabled: false });
    const { task } = sweep(guest);

    expect(task.schedule(settings).enabled).toBe(false);
    const receipt = await task.run(context({ settings }));

    expect(receipt.status).toBe('skipped');
    expect(guest.calls).toEqual([]);
    expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, 'old')).toBe(true);
  });

  // risk: dry run must report without deleting.
  it('dry run reports the bytes it would free and deletes nothing', async() => {
    const guest = new FakeGuest().folder(VM_LEFTOVER_WORKTREES_ROOT, 'old', { bytes: 7_000 });
    const { task, logger } = sweep(guest);

    const receipt = await task.run(context({ dryRun: true }));

    expect(guest.exists(VM_LEFTOVER_WORKTREES_ROOT, 'old')).toBe(true);
    expect(guest.deleteCalls.every(call => call.dry)).toBe(true);
    expect(receipt).toMatchObject({ status: 'dry-run', bytesFreed: 7_000 });
    expect(logger.info).toHaveBeenCalledWith(`[vm-leftovers] Would remove ${ VM_LEFTOVER_WORKTREES_ROOT }/old bytes=7000`);
  });
});
