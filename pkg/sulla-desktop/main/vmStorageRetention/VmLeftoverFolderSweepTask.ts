// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { AgentContainerInventory, type AgentWorkspaceContainerReferencePort } from '@pkg/main/agentContainerPrune/AgentContainerInventory';
import { AgentWorkspaceOwnershipResolver } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { PersistenceKeyHasher } from '@pkg/main/agentContainerPrune/AgentWorkspacePersistenceKeyHasher';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { GuestConversationWorkspaceRemover, type AgentWorkspaceDirectoryPort } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';
import { AgentWorkspaceTaskThreadRepository, type AgentWorkspaceTaskThreadPort } from '@pkg/main/agentContainerPrune/repositories/AgentWorkspaceTaskThreadRepository';

import { GUEST_DELETION_GUARD_SHELL, GuestDirectoryJanitor, type GuestScriptRunner } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import {
  VmRetentionReceipts,
  type VmGuestCommandPort,
  type VmRetentionReceipt,
  type VmRetentionTask,
  type VmRetentionTaskContext,
  type VmRetentionTaskSchedule,
  type VmStorageRetentionLogger,
} from './VmStorageRetentionTypes';

export const VM_LEFTOVER_CONVERSATIONS_ROOT = '/mnt/data/sulla/runtime/conversations';
export const VM_LEFTOVER_WORKTREES_ROOT = '/mnt/worktrees';
export const VM_LEFTOVER_SCRATCH_ROOT = '/mnt/worktrees/_scratch';

const HOUR_MS = 60 * 60 * 1_000;
/** Dot- and underscore-prefixed names (_scratch, _secrets, _tools, .sulla-removing-*) never match. */
const LEFTOVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/;

/** One VM directory whose direct children the sweep may remove. */
export interface VmLeftoverRoot {
  /** Short, path-free label used in receipt notes. */
  label: string;
  path: string;
  /** Children that are never candidates, on top of the dot/underscore rule. */
  reserved: readonly string[];
  ownership: VmLeftoverOwnershipPort;
  /** Keep any child holding a git checkout with recoverable work (dirty, unpushed, stashed, linked worktrees, or unreadable). */
  gitGuard?: boolean;
}

/** Guest evidence for one child: `idle` is the only verdict that allows a delete. */
export interface VmLeftoverInspection {
  name: string;
  verdict: 'idle' | 'keep';
  reason: string;
}

export interface VmLeftoverInspectionPort {
  /** `undefined` when the root is absent or not canonical. */
  inspect(root: string, names: readonly string[], minIdleMinutes: number, options?: { gitGuard?: boolean }): Promise<VmLeftoverInspection[] | undefined>;
}

/** Decides whether a child belongs to something still alive. Anything it cannot prove dead is kept. */
export interface VmLeftoverOwnershipPort {
  /** Returns, per name, `eligible` or the reason it is kept. A missing name is kept. */
  assess(names: readonly string[]): Promise<Map<string, string>>;
}

export interface VmLeftoverJanitorPort {
  list: GuestDirectoryJanitor['list'];
  delete: GuestDirectoryJanitor['delete'];
}

export interface VmLeftoverFolderSweepDependencies {
  janitor: VmLeftoverJanitorPort;
  inspector: VmLeftoverInspectionPort;
  roots: readonly VmLeftoverRoot[];
  logger: VmStorageRetentionLogger;
}

/**
 * One bounded guest pass over a root's candidates. A child is `idle` only when
 * it is a real directory (not a symlink, not a mount point), no container in
 * any state mounts it or anything inside it, no process has its cwd, root or an
 * open file inside it, and a time-bounded `find -xdev` (never following links)
 * found nothing modified within the idle window. With the git guard on, every
 * git checkout in the child (its own .git, or one up to two levels down) must
 * also be clean, have no commits missing from every remote, no stashes and no
 * linked worktrees; any git error or timeout keeps it. Every failure keeps the child.
 */
export class GuestVmLeftoverInspector implements VmLeftoverInspectionPort {
  private static readonly SCRIPT = [
    'set -u',
    GUEST_DELETION_GUARD_SHELL,
    'root="$1"; idle="$2"; gitguard="$3"; shift 3',
    'sulla_real_root "$root"',
    // Prints nothing when the checkout at $1 holds no recoverable work, else the keep reason.
    'sulla_git_verdict() {',
    '  d="$1"',
    '  g() { timeout 60 git -c safe.directory="*" -c core.fsmonitor=false --no-optional-locks -C "$d" "$@" 2>/dev/null; }',
    '  if [ -d "$d/.git/worktrees" ] && [ -n "$(ls -A -- "$d/.git/worktrees" 2>/dev/null)" ]; then echo git-linked-worktrees; return; fi',
    // A main clone (.git directory) is kept while any other listed worktree still exists; a linked worktree's own main clone is expected.
    '  if [ -d "$d/.git" ]; then',
    '    wt=$(g worktree list --porcelain) || { echo git-unknown; return; }',
    '    if printf "%s\\n" "$wt" | sed -n "s/^worktree //p" | { while IFS= read -r w; do if [ "$w" != "$d" ] && [ -e "$w" ]; then exit 0; fi; done; exit 1; }; then echo git-linked-worktrees; return; fi',
    '  fi',
    '  st=$(g status --porcelain --untracked-files=all) || { echo git-unknown; return; }',
    '  if [ -n "$st" ]; then echo git-dirty; return; fi',
    '  if g rev-parse -q --verify HEAD >/dev/null; then refs="HEAD --branches"; else refs="--branches"; fi',
    '  un=$(g log $refs --not --remotes --oneline) || { echo git-unknown; return; }',
    '  if [ -n "$un" ]; then echo git-unpushed; return; fi',
    '  sh=$(g stash list) || { echo git-unknown; return; }',
    '  if [ -n "$sh" ]; then echo git-stashed; return; fi',
    '}',
    'echo "#root-ok"',
    'if sources=$(sulla_mount_sources); then docker=ok; else docker=unknown; sources=""; fi',
    'procs=unknown',
    'if [ "$(id -u)" = 0 ] && [ -r /proc/self/fd ]; then',
    '  opened=$(for p in /proc/[0-9]*; do for l in "$p/cwd" "$p/root" "$p"/fd/*; do readlink -- "$l" 2>/dev/null; done; done; true) && procs=ok',
    'fi',
    'for name in "$@"; do',
    '  cand="$root/$name"',
    '  if [ -L "$cand" ]; then echo "keep symlink $name"; continue; fi',
    '  if [ ! -d "$cand" ]; then echo "keep not-directory $name"; continue; fi',
    '  if mountpoint -q -- "$cand" 2>/dev/null; then echo "keep mountpoint $name"; continue; fi',
    '  if [ "$docker" != ok ]; then echo "keep docker-unavailable $name"; continue; fi',
    '  if printf "%s\\n" "$sources" | awk -v c="$cand" \'$0 != "" && (index(c "/", $0 "/") == 1 || index($0 "/", c "/") == 1) { f = 1 } END { exit f ? 0 : 1 }\'; then echo "keep mounted $name"; continue; fi',
    '  if [ "$procs" != ok ]; then echo "keep process-scan-failed $name"; continue; fi',
    '  if printf "%s\\n" "$opened" | awk -v c="$cand" \'index($0 "/", c "/") == 1 { f = 1 } END { exit f ? 0 : 1 }\'; then echo "keep open-by-process $name"; continue; fi',
    '  fresh=$(timeout 60 find "$cand" -xdev -mmin "-$idle" -print -quit 2>/dev/null) || { echo "keep scan-failed $name"; continue; }',
    '  if [ -n "$fresh" ]; then echo "keep fresh $name"; continue; fi',
    '  if [ "$gitguard" = 1 ]; then',
    '    gits=$(timeout 60 find "$cand" -xdev -maxdepth 3 -name .git -print 2>/dev/null) || { echo "keep git-unknown $name"; continue; }',
    '    verdict=$(printf "%s\\n" "$gits" | while IFS= read -r dotgit; do [ -n "$dotgit" ] || continue; v=$(sulla_git_verdict "${dotgit%/.git}"); [ -n "$v" ] && { echo "$v"; break; }; done)',
    '    if [ -n "$verdict" ]; then echo "keep $verdict $name"; continue; fi',
    '  fi',
    '  echo "idle - $name"',
    'done',
  ].join('\n');

  constructor(private readonly scripts: GuestScriptRunner) {}

  async inspect(root: string, names: readonly string[], minIdleMinutes: number, options: { gitGuard?: boolean } = {}): Promise<VmLeftoverInspection[] | undefined> {
    const minutes = Math.max(1, Math.trunc(minIdleMinutes));
    const output = await this.scripts.run('sulla-vm-leftover-inspect', GuestVmLeftoverInspector.SCRIPT, [root, String(minutes), options.gitGuard ? '1' : '0', ...names], 10 * 60_000);
    if (!/^#root-ok$/m.test(output)) return undefined;
    const requested = new Set(names);
    const inspections: VmLeftoverInspection[] = [];
    for (const line of output.split('\n')) {
      const match = /^(idle|keep) (\S+) ([^/\s]+)$/.exec(line.trim());
      if (!match || !requested.has(match[3])) continue;
      inspections.push(match[1] === 'idle'
        ? { name: match[3], verdict: 'idle', reason: 'idle' }
        : { name: match[3], verdict: 'keep', reason: match[2] });
    }
    return inspections;
  }
}

/**
 * Worktrees and scratch folders carry no job identity; guest evidence (mounts,
 * processes, mtimes and the git guard) decides. agent_job_tasks has no path or
 * branch column, so matching folders to live jobs would mean scanning task
 * payloads; the git guard (nothing unpushed, dirty or stashed) is the proof instead.
 */
export class UntrackedLeftoverOwnership implements VmLeftoverOwnershipPort {
  async assess(names: readonly string[]): Promise<Map<string, string>> {
    return new Map(names.map(name => [name, 'eligible']));
  }
}

/**
 * Chat runtimes reuse the agent-container pruner's ownership proof: a hash is
 * eligible only when it maps to a finished hidden delegated job past its reopen
 * window (or a job long gone from agent_jobs). Conversation-owned, tab, running,
 * parked, unknown or unreadable owners are kept.
 */
export class ConversationLeftoverOwnership implements VmLeftoverOwnershipPort {
  constructor(
    private readonly directories: Pick<AgentWorkspaceDirectoryPort, 'list'>,
    private readonly references: AgentWorkspaceContainerReferencePort,
    private readonly owners: Pick<AgentWorkspaceOwnershipResolver, 'resolve'>,
    private readonly policy: Pick<AgentWorkspaceRetentionPolicy, 'assess'>,
    private readonly now: () => number = Date.now,
  ) {}

  async assess(names: readonly string[]): Promise<Map<string, string>> {
    const decisions = new Map<string, string>();
    if (!names.length) return decisions;
    const listings = new Map((await this.directories.list()).map(listing => [listing.hash, listing]));
    const known = names.filter(name => listings.has(name));
    names.filter(name => !listings.has(name)).forEach(name => decisions.set(name, 'owner-unknown'));
    if (!known.length) return decisions;
    const owners = await this.owners.resolve({
      hashes:            known,
      references:        await this.references.listWorkspaceReferences(),
      gitStates:         new Map(known.map(name => [name, listings.get(name)?.gitState ?? null])),
      delegatedEvidence: new Map(),
    });
    const now = this.now();
    for (const name of known) {
      const listing = listings.get(name);
      const ownership = owners.get(name);
      if (!listing || !ownership) {
        decisions.set(name, 'owner-unknown');
        continue;
      }
      const decision = this.policy.assess({
        hash:                  name,
        owner:                 ownership.owner,
        referencedByContainer: ownership.referencedByContainer,
        newestMtimeMs:         listing.newestShallowMtimeMs,
        legacyRepoPresent:     listing.legacyRepoPresent,
        unsafe:                listing.unsafe,
      }, now, 'timer');
      decisions.set(name, decision.remove ? 'eligible' : decision.reason);
    }
    return decisions;
  }
}

/**
 * S3: hourly removal of VM leftovers (old chat runtimes, worktrees and clones,
 * scratch folders) that no container mounts, no process uses, no live job or
 * conversation owns, and where nothing changed within
 * storage.vmLeftovers.minIdleMinutes. Only direct children of the three roots
 * are candidates; every delete goes through the guarded janitor, which
 * re-checks symlinks, canonical paths and container mounts, renames aside and
 * removes with --one-file-system. Each removal is logged with path and bytes.
 */
export class VmLeftoverFolderSweepTask implements VmRetentionTask {
  readonly name = 'vm-leftover-folders';
  readonly weight = 'heavy';

  constructor(private readonly dependencies: VmLeftoverFolderSweepDependencies) {}

  /** Composition for the retention runtime factory. */
  static create(scripts: GuestScriptRunner, janitor: GuestDirectoryJanitor, guest: VmGuestCommandPort, logger: VmStorageRetentionLogger): VmLeftoverFolderSweepTask {
    const hasher = new PersistenceKeyHasher();
    const threads: AgentWorkspaceTaskThreadPort = new AgentWorkspaceTaskThreadRepository(new DesktopPostgresConnection(postgresClient));
    const conversations = new ConversationLeftoverOwnership(
      new GuestConversationWorkspaceRemover({ run: (args, input, timeoutMs) => guest.run(args, { input, timeoutMs }) }, VM_LEFTOVER_CONVERSATIONS_ROOT),
      new AgentContainerInventory({ run: args => guest.run(['docker', ...args]) }, hasher),
      new AgentWorkspaceOwnershipResolver(threads, hasher),
      new AgentWorkspaceRetentionPolicy(),
    );
    const untracked = new UntrackedLeftoverOwnership();
    return new VmLeftoverFolderSweepTask({
      janitor,
      inspector: new GuestVmLeftoverInspector(scripts),
      logger,
      roots:     [
        { label: 'chat-runtimes', path: VM_LEFTOVER_CONVERSATIONS_ROOT, reserved: [], ownership: conversations },
        { label: 'worktrees', path: VM_LEFTOVER_WORKTREES_ROOT, reserved: ['_scratch', '_secrets', '_tools'], ownership: untracked, gitGuard: true },
        { label: 'scratch', path: VM_LEFTOVER_SCRATCH_ROOT, reserved: [], ownership: untracked, gitGuard: true },
      ],
    });
  }

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.vmLeftoversEnabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    if (!context.settings.vmLeftoversEnabled) return VmRetentionReceipts.skipped('vm-leftovers-disabled');
    let bytes = 0;
    const notes: string[] = [];
    for (const root of this.dependencies.roots) {
      if (context.signal?.aborted) {
        notes.push(`${ root.label }-aborted`);
        break;
      }
      try {
        const swept = await this.sweepRoot(root, context);
        bytes += swept.bytes;
        notes.push(...swept.notes);
      } catch (error) {
        // Fail closed per root: nothing further is deleted under it this pass.
        notes.push(`${ root.label }-failed`);
        this.dependencies.logger.warn(`[vm-leftovers] Kept everything under ${ root.path }: ${ String(error) }`);
      }
    }
    return VmRetentionReceipts.completed(bytes, notes, context.dryRun);
  }

  private async sweepRoot(root: VmLeftoverRoot, context: VmRetentionTaskContext): Promise<{ bytes: number; notes: string[] }> {
    const entries = await this.dependencies.janitor.list(root.path);
    if (!entries) return { bytes: 0, notes: [`${ root.label }-root-absent`] };
    const kept: Record<string, number> = {};
    const keep = (reason: string) => { kept[reason] = (kept[reason] ?? 0) + 1 };

    const directories: string[] = [];
    for (const entry of entries) {
      if (!LEFTOVER_NAME.test(entry.name) || root.reserved.includes(entry.name)) keep('protected-name');
      else if (entry.type === 'l') keep('symlink');
      else if (entry.type !== 'd') keep('not-directory');
      else directories.push(entry.name);
    }

    const idle = new Set<string>();
    if (directories.length) {
      const inspections = await this.dependencies.inspector.inspect(root.path, directories, context.settings.values.vmLeftoversMinIdleMinutes, { gitGuard: root.gitGuard === true });
      if (!inspections) return { bytes: 0, notes: [`${ root.label }-root-absent`] };
      const verdicts = new Map(inspections.map(inspection => [inspection.name, inspection]));
      for (const name of directories) {
        const inspection = verdicts.get(name);
        if (inspection?.verdict === 'idle') idle.add(name);
        else keep(inspection?.reason ?? 'not-inspected');
      }
    }

    const eligible: string[] = [];
    if (idle.size) {
      const decisions = await root.ownership.assess([...idle]);
      for (const name of idle) {
        const decision = decisions.get(name) ?? 'owner-unknown';
        if (decision === 'eligible') eligible.push(name);
        else keep(decision);
      }
    }

    let bytes = 0;
    let removed = 0;
    if (eligible.length) {
      if (!context.dryRun) await context.mutationGuard?.assertAllowed();
      const outcomes = await this.dependencies.janitor.delete(root.path, eligible, context.dryRun);
      for (const outcome of outcomes) {
        if (outcome.deleted) {
          bytes += outcome.bytes;
          removed++;
          this.dependencies.logger.info(`[vm-leftovers] ${ context.dryRun ? 'Would remove' : 'Removed' } ${ outcome.path } bytes=${ outcome.bytes }`);
        } else {
          keep(`guard-${ outcome.skipReason ?? 'unknown' }`);
        }
      }
    }
    return {
      bytes,
      notes: [
        `${ root.label }-removed:${ removed }`,
        ...Object.entries(kept).map(([reason, count]) => `${ root.label }-kept-${ reason }:${ count }`),
      ],
    };
  }
}
