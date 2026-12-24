// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BranchTestCommandPolicy } from './BranchTestCommandPolicy';
import type { BranchWorktreeManager } from './BranchWorktreeManager';
import type { SharedPackageStore } from './SharedPackageStore';
import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { SharedWorkspaceRegistry } from './SharedWorkspaceRegistry';
import type { AttachedWorktree } from './SharedWorkspaceTypes';
import type { WorkspaceResetGate } from './WorkspaceConcurrency';

export interface BranchTestRunnerDependencies {
  registry:  Pick<SharedWorkspaceRegistry, 'ensure'>;
  worktrees: Pick<BranchWorktreeManager, 'attachReadOnly' | 'detachReadOnly'>;
  store:     Pick<SharedPackageStore, 'runShared'>;
  /**
   * The shared reset gate. The runner holds a read token for the whole run
   * (ensure, attach, command, detach), so a reset never wipes `wt-ro` or the
   * container mid-run. Optional only for callers without a gate.
   */
  gate?:     Pick<WorkspaceResetGate, 'withReader'>;
  /** Default: BranchTestCommandPolicy (no installs, no snapshot updates). */
  commands?: Pick<BranchTestCommandPolicy, 'assertReadOnly'>;
  now?:      () => number;
}

export interface BranchTestRunnerOptions {
  defaultTimeoutSeconds?: number;
  maxTimeoutSeconds?:     number;
  /** Bytes of combined stdout+stderr kept from the end of the output. */
  tailBytes?:             number;
  /** Extra host-side time on top of the command's own timeout (lock wait, exec overhead). */
  graceSeconds?:          number;
}

export interface BranchTestRunRequest {
  repo:            string;
  branch:          string;
  command:         string;
  timeoutSeconds?: number;
}

export interface BranchTestRunReport {
  repo:            string;
  branch:          string;
  /** Worktree the command ran in. */
  path:            string;
  /**
   * `writer-worktree`: the worker's own worktree (sees its uncommitted work).
   * `pushed-branch`: a detached read-only tree at `origin/<branch>`.
   */
  source:          'writer-worktree' | 'pushed-branch';
  exitCode:        number;
  passed:          boolean;
  /** The command hit `timeoutSeconds` and was killed. */
  timedOut:        boolean;
  timeoutSeconds:  number;
  outputTail:      string;
  /** Total combined output bytes; more than `outputTail` holds when truncated. */
  outputBytes:     number;
  outputTruncated: boolean;
  /**
   * True when HEAD or `git status` of the worktree differed after the
   * command: the command itself wrote to the tree (this runner never does).
   */
  worktreeChanged: boolean;
  /** A `pushed-branch` tree was removed afterwards (the writer's worktree is never removed). */
  detached:        boolean;
  durationMs:      number;
}

interface SharedAttachment {
  attached: Promise<AttachedWorktree>;
  users:    number;
}

/** Output marker the run script prints; never part of a command's own output section. */
const MARKER = '__SULLA_BRANCH_TEST__';

/**
 * Runs a command (usually a test command) against a worker's branch inside
 * the repo's shared workspace without a push and without writing to the
 * branch (W5): attaches it read-only (BranchWorktreeManager.attachReadOnly),
 * runs the command under the shared packages lock
 * (SharedPackageStore.runShared, so an install never swaps node_modules
 * mid-run), returns the exit code and a bounded tail of output, then detaches.
 *
 * Concurrent runs on the same branch share one read-only attachment; the
 * last one to finish detaches it, so a run never loses its tree under it.
 * Each run holds a reset-gate read token from attach to detach, so a reset
 * waits for it. The command runs in the writer's live worktree when the
 * writer has one, so commands that write (installs, snapshot updates) are
 * refused up front (BranchTestCommandPolicy); there is no snapshot copy.
 */
export class BranchTestRunner {
  private readonly attachments = new Map<string, SharedAttachment>();
  /** A read-only tree being removed; a new attach of the same branch waits for it. */
  private readonly detaching = new Map<string, Promise<boolean>>();
  private readonly now: () => number;
  private readonly defaultTimeoutSeconds: number;
  private readonly maxTimeoutSeconds: number;
  private readonly tailBytes: number;
  private readonly graceSeconds: number;
  private readonly commands: Pick<BranchTestCommandPolicy, 'assertReadOnly'>;

  constructor(private readonly deps: BranchTestRunnerDependencies, options: BranchTestRunnerOptions = {}) {
    this.now = deps.now ?? Date.now;
    this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? 10 * 60;
    // 25 min + grace stays under the 30 min ceiling ToolDeadlinePolicy gives any tool call.
    this.maxTimeoutSeconds = options.maxTimeoutSeconds ?? 25 * 60;
    this.tailBytes = options.tailBytes ?? 16 * 1024;
    this.graceSeconds = options.graceSeconds ?? 2 * 60;
    this.commands = deps.commands ?? new BranchTestCommandPolicy();
  }

  async run(request: BranchTestRunRequest): Promise<BranchTestRunReport> {
    const started = this.now();
    const command = request.command.trim();
    if (!command) throw new Error('command is required');
    this.commands.assertReadOnly(command);
    SharedWorkspaceLayout.assertBranch(request.branch);
    const layout = SharedWorkspaceLayout.forRepo(request.repo);
    const timeoutSeconds = this.timeoutSeconds(request.timeoutSeconds);

    const runAttached = () => this.withAttachment(layout.repo, request.branch, async attached => {
      const output = await this.deps.store.runShared(attached.workspace, attached.path, this.script(),
        [command, String(timeoutSeconds), String(this.tailBytes)], (timeoutSeconds + this.graceSeconds) * 1000);
      return this.parse(output);
    });
    // One read token for the whole run; the gate lets the nested ensure/attach/detach in without waiting.
    const { attached, value: parsed, detached } = this.deps.gate ? await this.deps.gate.withReader(layout.repo, runAttached) : await runAttached();
    return {
      repo:            layout.repo,
      branch:          request.branch,
      path:            attached.path,
      source:          attached.path === layout.worktreePath(request.branch) ? 'writer-worktree' : 'pushed-branch',
      exitCode:        parsed.exitCode,
      passed:          parsed.exitCode === 0,
      // `timeout` exits 124 on its deadline, 137 when the follow-up kill was needed;
      // a 137 before the deadline is the command itself being killed (e.g. out of memory).
      timedOut:        (parsed.exitCode === 124 || parsed.exitCode === 137) && parsed.elapsedSeconds >= timeoutSeconds,
      timeoutSeconds,
      outputTail:      parsed.tail,
      outputBytes:     parsed.size,
      outputTruncated: parsed.size > Buffer.byteLength(parsed.tail),
      worktreeChanged: parsed.before !== parsed.after,
      detached,
      durationMs:      this.now() - started,
    };
  }

  private timeoutSeconds(requested?: number): number {
    if (requested === undefined || requested === null) return this.defaultTimeoutSeconds;
    if (!Number.isFinite(requested) || requested <= 0) throw new Error('timeoutSeconds must be a positive number');
    return Math.min(Math.ceil(requested), this.maxTimeoutSeconds);
  }

  /**
   * Attaches (or joins an attachment already in use for this branch), runs
   * `action`, and releases the attachment even when `action` throws; the
   * last user detaches it.
   */
  private async withAttachment<T>(repo: string, branch: string, action: (attached: AttachedWorktree) => Promise<T>):
    Promise<{ attached: AttachedWorktree; value: T; detached: boolean }> {
    const key = `${ repo }\n${ branch }`;
    let entry = this.attachments.get(key);
    if (!entry) {
      entry = { attached: this.attachAfterDetach(key, repo, branch), users: 0 };
      this.attachments.set(key, entry);
    }
    entry.users += 1;
    let attached: AttachedWorktree;
    try {
      attached = await entry.attached;
    } catch (error) {
      await this.release(key, entry);
      throw error;
    }
    let value: T;
    try {
      value = await action(attached);
    } catch (error) {
      await this.release(key, entry);
      throw error;
    }
    const detached = await this.release(key, entry);
    return { attached, value, detached };
  }

  private async attachAfterDetach(key: string, repo: string, branch: string): Promise<AttachedWorktree> {
    await this.detaching.get(key);
    const workspace = await this.deps.registry.ensure(repo);
    return this.deps.worktrees.attachReadOnly(workspace, branch);
  }

  /** Drops one user; the last one removes a read-only tree. A failed removal is reported, never thrown. */
  private async release(key: string, entry: SharedAttachment): Promise<boolean> {
    entry.users -= 1;
    if (entry.users > 0) return false;
    if (this.attachments.get(key) === entry) this.attachments.delete(key);
    const removal = this.detach(entry);
    this.detaching.set(key, removal);
    try {
      return await removal;
    } finally {
      if (this.detaching.get(key) === removal) this.detaching.delete(key);
    }
  }

  private async detach(entry: SharedAttachment): Promise<boolean> {
    try {
      return await this.deps.worktrees.detachReadOnly(await entry.attached);
    } catch {
      // Attach failed or the workspace went away (a reset wipes wt-ro anyway).
      return false;
    }
  }

  /**
   * Runs `$1` under `timeout` in the worktree (cwd), with output to a temp
   * file outside the worktree, and prints a small header (exit code, output
   * size, worktree state before and after) followed by the output's last
   * `$3` bytes. Always exits 0 so the command's own exit code reaches the
   * caller. `git status` runs with GIT_OPTIONAL_LOCKS=0 so it never writes
   * the index of a writer's worktree.
   */
  private script(): string {
    return [
      'cmd="$1"; secs="$2"; keep="$3"',
      'log=$(mktemp "${TMPDIR:-/tmp}/sulla-branch-test.XXXXXX")',
      'state() { printf "%s %s" "$(git rev-parse HEAD 2>/dev/null)" "$(GIT_OPTIONAL_LOCKS=0 git status --porcelain 2>/dev/null | cksum)"; }',
      'before=$(state); t0=$(date +%s)',
      'timeout -k 5 "$secs" sh -c "$cmd" >"$log" 2>&1 </dev/null',
      'code=$?; t1=$(date +%s)',
      'after=$(state)',
      'size=$(wc -c <"$log" | tr -d " ")',
      `printf '${ MARKER } exit=%s size=%s elapsed=%s\\n' "$code" "$size" "$((t1 - t0))"`,
      `printf '${ MARKER } before=%s\\n' "$before"`,
      `printf '${ MARKER } after=%s\\n' "$after"`,
      `printf '${ MARKER } output\\n'`,
      'tail -c "$keep" "$log"',
      'rm -f -- "$log"',
      'exit 0',
    ].join('\n');
  }

  private parse(output: string): ParsedRun {
    const start = output.indexOf(`${ MARKER } output\n`);
    if (start < 0) throw new Error('Branch test run produced no result header (the run script did not finish)');
    const header = output.slice(0, start);
    const exit = new RegExp(`${ MARKER } exit=(\\d+) size=(\\d+) elapsed=(\\d+)`).exec(header);
    if (!exit) throw new Error('Branch test run result header is malformed');
    const field = (name: string) => new RegExp(`${ MARKER } ${ name }=(.*)`).exec(header)?.[1] ?? '';
    return {
      exitCode:       Number(exit[1]),
      size:           Number(exit[2]),
      elapsedSeconds: Number(exit[3]),
      before:         field('before'),
      after:          field('after'),
      tail:           output.slice(start + `${ MARKER } output\n`.length),
    };
  }
}

interface ParsedRun {
  exitCode:       number;
  size:           number;
  elapsedSeconds: number;
  before:         string;
  after:          string;
  tail:           string;
}
