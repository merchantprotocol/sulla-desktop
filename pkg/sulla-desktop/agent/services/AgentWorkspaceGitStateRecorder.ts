// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'node:crypto';
import * as path from 'node:path';

/** File name of the git-state receipt inside `<GUEST_CONVERSATIONS_ROOT>/<hash>/` (shared contract with the pruner). */
export const WORKSPACE_GIT_STATE_FILE = '.workspace-git-state.json';

/**
 * Schema version of `.workspace-git-state.json`. Version 2 receipts scan the container's real
 * working roots and report a missing root as an error. Version 1 receipts scanned a VM path that
 * does not exist inside container-local agents, so the pruner never trusts them as clean proof.
 */
export const WORKSPACE_GIT_STATE_RECEIPT_VERSION = 2;

/** Docker label carrying the 32-hex persistence hash of an agent container (shared contract with the pruner). */
export const PERSISTENCE_HASH_LABEL = 'com.sulla.persistence-hash';
/** Docker label carrying `delegated` or `conversation` (shared contract with the pruner). */
export const PERSISTENCE_KIND_LABEL = 'com.sulla.persistence-kind';

export type AgentPersistenceKind = 'delegated' | 'conversation';

/**
 * Identity of an agent thread's persistent VM directory. The hash names
 * `<GUEST_CONVERSATIONS_ROOT>/<hash>`; the kind tells the pruner whether the
 * key was a plain delegated threadId or a `conversation:<channel>:<thread>` key.
 */
export class AgentPersistenceKey {
  private static readonly CONVERSATION_PREFIX = 'conversation:';

  private constructor(readonly hash: string, readonly kind: AgentPersistenceKind) {}

  static from(persistenceKey: string | undefined): AgentPersistenceKey | undefined {
    if (!persistenceKey) return undefined;
    const hash = crypto.createHash('sha256').update(persistenceKey).digest('hex').slice(0, 32);
    const kind: AgentPersistenceKind = persistenceKey.startsWith(AgentPersistenceKey.CONVERSATION_PREFIX) ? 'conversation' : 'delegated';

    return new AgentPersistenceKey(hash, kind);
  }

  labels(): Record<string, string> {
    return { [PERSISTENCE_HASH_LABEL]: this.hash, [PERSISTENCE_KIND_LABEL]: this.kind };
  }
}

export interface AgentWorkspaceGitRepoState {
  path:            string;
  branch:          string | null;
  head:            string | null;
  dirtyFiles:      number;
  unpushedCommits: number;
  upstream:        string | null;
}

/** Exact on-disk shape of `.workspace-git-state.json`. A missing file means the state is unknown. */
export interface AgentWorkspaceGitStateReceipt {
  version:       typeof WORKSPACE_GIT_STATE_RECEIPT_VERSION;
  checkedAt:     number;
  containerName: string;
  jobId:         string | null;
  taskIndex:     number | null;
  /** `conversation` for tab/chat-owned workspaces; the pruner never deletes those. */
  persistenceKind: AgentPersistenceKind | null;
  repos:         AgentWorkspaceGitRepoState[];
  error:         string | null;
}

/** Compact summary carried on the cleanup receipt. */
export interface AgentWorkspaceGitStateSummary {
  receiptPath:     string;
  written:         boolean;
  repos:           number;
  dirtyFiles:      number;
  unpushedCommits: number;
  error:           string | null;
}

/** Runs a command inside a running agent container and returns its stdout. */
export interface AgentContainerExecPort {
  exec(containerName: string, args: string[], timeoutMs: number): Promise<string>;
}

/** Atomically replaces one file on the VM (tmp + rename, never following links). */
export interface GuestAtomicFileWriterPort {
  replace(filePath: string, content: string): Promise<void>;
}

export interface AgentWorkspaceGitStateClock {
  now(): number;
}

export interface AgentWorkspaceGitStateLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface AgentWorkspaceGitStateTarget {
  containerName:  string;
  persistenceDir: string;
  /**
   * Paths INSIDE the container that must be scanned: its provider workspace (the WorkingDir in
   * the writable layer) and /workspace. Each must exist; a missing one makes the receipt an error.
   */
  workspaceRoots: readonly string[];
  jobId:          string | null;
  taskIndex:      number | null;
  persistenceKind: AgentPersistenceKind | null;
}

/**
 * Shell run inside the container. It lists git repos under every requested root (`$@`), /tmp and the
 * container user's $HOME (depth <= 4, same filesystem only, skipping node_modules), de-duplicated,
 * and prints one tab-separated `R` line per repo. GIT_OPTIONAL_LOCKS=0 keeps `git status` from
 * rewriting the index, so the probe changes nothing it inspects. A count that fails prints -1.
 * The unpushed count is every commit reachable from HEAD or ANY local branch that no remote-tracking
 * ref contains (`rev-list HEAD --branches --not --remotes`), so work on a branch that is not checked
 * out, or on a branch whose upstream is another local branch, is never read as 0.
 * Stash entries are added to the unpushed count, since a stash never leaves the machine.
 * A requested root that is missing or not a directory prints an `E` line (the work may live there,
 * so its absence is never "no repositories"); /tmp and $HOME are optional extras.
 * A root whose `find` fails prints an `E` line, and the script prints a final `D` line only when
 * the whole scan ran to the end, so "no repositories" is only trusted from a complete, error-free scan.
 * Shared with StoppedAgentContainerGitStateProbe, which runs it read-only against a stopped container.
 */
export const AGENT_WORKSPACE_GIT_STATE_SCRIPT = [
  'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0',
  'g() { git -c safe.directory="*" -c core.fsmonitor=false "$@"; }',
  'scan() { find "$1" -xdev -maxdepth 4 -name node_modules -prune -o -name .git -print -prune 2>/dev/null || printf "%s\\n" "!scan-error:$1"; }',
  '{',
  '  [ "$#" -gt 0 ] || printf "%s\\n" "!missing-root:(no root requested)"',
  '  for root in "$@"; do',
  '    if [ -n "$root" ] && [ -d "$root" ]; then scan "$root"; else printf "%s\\n" "!missing-root:$root"; fi',
  '  done',
  '  for root in /tmp "${HOME:-}"; do',
  '    [ -n "$root" ] && [ -d "$root" ] || continue',
  '    scan "$root"',
  '  done',
  '} | sort -u | while IFS= read -r marker; do',
  '  case "$marker" in',
  '    "!scan-error:"*) printf "E\\t%s\\n" "${marker#!scan-error:}"; continue ;;',
  '    "!missing-root:"*) printf "E\\t%s (missing root)\\n" "${marker#!missing-root:}"; continue ;;',
  '  esac',
  '  d=$(dirname "$marker")',
  '  cd "$d" 2>/dev/null || continue',
  '  branch=$(g symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
  '  head=$(g rev-parse --verify --quiet HEAD 2>/dev/null || true)',
  '  upstream=$(g rev-parse --abbrev-ref --symbolic-full-name "@{u}" 2>/dev/null || true)',
  '  if out=$(g status --porcelain 2>/dev/null); then dirty=$(printf "%s" "$out" | grep -c . || true); else dirty=-1; fi',
  // Every local commit not on any remote-tracking ref counts: HEAD (also detached) plus EVERY local
  // branch, checked out or not. @{u} is display-only: an upstream can be another LOCAL branch.
  '  if [ -z "$head" ]; then unpushed=$(g rev-list --count --branches --not --remotes 2>/dev/null) || unpushed=-1',
  '  else unpushed=$(g rev-list --count HEAD --branches --not --remotes 2>/dev/null) || unpushed=-1; fi',
  // A stash is local-only work too: each stash entry counts as one unpushed commit.
  '  stashes=0',
  '  if g rev-parse --verify --quiet refs/stash >/dev/null 2>&1; then stashes=$(g rev-list --walk-reflogs --count refs/stash 2>/dev/null) || stashes=-1; fi',
  '  if [ "$unpushed" -ge 0 ] 2>/dev/null && [ "$stashes" -ge 0 ] 2>/dev/null; then unpushed=$((unpushed + stashes)); else unpushed=-1; fi',
  '  printf "R\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$d" "$branch" "$head" "$upstream" "$dirty" "$unpushed"',
  'done',
  'printf "D\\n"',
].join('\n');

/**
 * Runs the script under `timeout` when the image has it; the caller's deadline bounds it either way.
 * Arguments: seconds, script, then every root to scan.
 */
export const AGENT_WORKSPACE_GIT_STATE_WRAPPER = 's=$1; c=$2; shift 2; if command -v timeout >/dev/null 2>&1; then exec timeout "$s" sh -c "$c" sulla-git-state "$@"; else exec sh -c "$c" sulla-git-state "$@"; fi';

/** One parsed probe run: repos, repos whose counts failed, roots whose scan failed, and whether the scan finished. */
export interface AgentWorkspaceGitStateScan {
  repos:         AgentWorkspaceGitRepoState[];
  unknownCounts: string[];
  missingHeads:  string[];
  scanErrors:    string[];
  /** The script's final `D` line was seen: the scan ran to the end and was not cut off. */
  completed:     boolean;
}

/** Parses the probe's `R`/`E`/`D` lines into repo states; counts of -1 are reported as unknown. */
export class AgentWorkspaceGitStateParser {
  parse(stdout: string): AgentWorkspaceGitStateScan {
    const repos: AgentWorkspaceGitRepoState[] = [];
    const unknownCounts: string[] = [];
    const missingHeads: string[] = [];
    const scanErrors: string[] = [];
    let completed = false;
    for (const line of stdout.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] === 'D' && fields.length === 1) {
        completed = true;
        continue;
      }
      if (fields[0] === 'E' && fields.length === 2) {
        scanErrors.push(fields[1]);
        continue;
      }
      if (fields[0] !== 'R' || fields.length !== 7) continue;
      const [, repoPath, branch, head, upstream, dirty, unpushed] = fields;
      const dirtyFiles = this.count(dirty);
      const unpushedCommits = this.count(unpushed);
      if (dirtyFiles < 0 || unpushedCommits < 0) unknownCounts.push(repoPath);
      if (!head) missingHeads.push(repoPath);
      repos.push({
        path:     repoPath,
        branch:   branch || null,
        head:     head || null,
        dirtyFiles,
        unpushedCommits,
        upstream: upstream || null,
      });
    }
    return { repos, unknownCounts, missingHeads, scanErrors, completed };
  }

  private count(value: string): number {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1;
  }
}

/**
 * At task close, while the container still runs, records whether its checkout
 * holds unpushed or uncommitted work into `<persistenceDir>/.workspace-git-state.json`.
 * It never throws: a probe failure is written into the receipt's `error`, and a
 * write failure is logged and reported on the summary.
 */
export class AgentWorkspaceGitStateRecorder {
  static readonly DEFAULT_TIMEOUT_MS = 10_000;
  private static readonly WRITE_RESERVE_MS = 1_500;

  constructor(
    private readonly containerExec: AgentContainerExecPort,
    private readonly fileWriter: GuestAtomicFileWriterPort,
    private readonly clock: AgentWorkspaceGitStateClock,
    private readonly logger: AgentWorkspaceGitStateLogger,
    private readonly parser = new AgentWorkspaceGitStateParser(),
    private readonly timeoutMs = AgentWorkspaceGitStateRecorder.DEFAULT_TIMEOUT_MS,
  ) {}

  async record(target: AgentWorkspaceGitStateTarget): Promise<AgentWorkspaceGitStateSummary> {
    const receiptPath = path.posix.join(target.persistenceDir, WORKSPACE_GIT_STATE_FILE);
    // One deadline covers probe and write; the write gets whatever time the probe left.
    const deadlineAt = this.clock.now() + this.timeoutMs;
    const receipt = await this.probe(target, deadlineAt);
    let written = false;
    let writeError: string | null = null;
    try {
      await this.withDeadline(this.fileWriter.replace(receiptPath, `${ JSON.stringify(receipt) }\n`), 'receipt write', deadlineAt - this.clock.now());
      written = true;
    } catch (error) {
      writeError = this.message(error);
      this.logger.warn(`[AgentWorkspaceGitState] ${ target.containerName } receipt write failed: ${ writeError }`);
    }
    const summary: AgentWorkspaceGitStateSummary = {
      receiptPath,
      written,
      repos:           receipt.repos.length,
      dirtyFiles:      receipt.repos.reduce((sum, repo) => sum + Math.max(0, repo.dirtyFiles), 0),
      unpushedCommits: receipt.repos.reduce((sum, repo) => sum + Math.max(0, repo.unpushedCommits), 0),
      error:           receipt.error ?? writeError,
    };
    this.report(target.containerName, receipt, summary);
    return summary;
  }

  private async probe(target: AgentWorkspaceGitStateTarget, deadlineAt: number): Promise<AgentWorkspaceGitStateReceipt> {
    const base: Omit<AgentWorkspaceGitStateReceipt, 'checkedAt' | 'repos' | 'error'> = {
      version:         WORKSPACE_GIT_STATE_RECEIPT_VERSION,
      containerName:   target.containerName,
      jobId:           target.jobId,
      taskIndex:       target.taskIndex,
      persistenceKind: target.persistenceKind,
    };
    try {
      // Leave the write a reserve inside the shared deadline.
      const probeMs = Math.max(1, deadlineAt - this.clock.now() - AgentWorkspaceGitStateRecorder.WRITE_RESERVE_MS);
      const innerSeconds = String(Math.max(1, Math.floor(probeMs / 1000) - 1));
      const stdout = await this.withDeadline(this.containerExec.exec(
        target.containerName,
        ['sh', '-c', AGENT_WORKSPACE_GIT_STATE_WRAPPER, 'sulla-git-state-wrapper', innerSeconds, AGENT_WORKSPACE_GIT_STATE_SCRIPT, ...target.workspaceRoots],
        probeMs,
      ), 'git state probe', probeMs);
      const scan = this.parser.parse(stdout);
      return { ...base, checkedAt: this.clock.now(), repos: scan.repos, error: this.scanError(scan) };
    } catch (error) {
      const message = this.message(error);
      this.logger.warn(`[AgentWorkspaceGitState] ${ target.containerName } git state unknown: ${ message }`);
      return { ...base, checkedAt: this.clock.now(), repos: [], error: message };
    }
  }

  /**
   * Null when the scan proves the state. A scan that was cut off, hit an unreadable or missing
   * root, or could not count a repo stays unknown. A complete zero-repository receipt is recorded
   * without error, but the pruner still never treats it alone as proof that removal is safe.
   */
  private scanError(scan: AgentWorkspaceGitStateScan): string | null {
    if (scan.unknownCounts.length) return `git counts unavailable for: ${ scan.unknownCounts.join(', ') }`;
    if (scan.missingHeads.length) return `git HEAD unavailable for: ${ scan.missingHeads.join(', ') }`;
    if (scan.scanErrors.length) return `git repository scan failed under: ${ scan.scanErrors.join(', ') }`;
    if (!scan.completed) return 'git repository scan did not finish';

    return null;
  }

  private report(containerName: string, receipt: AgentWorkspaceGitStateReceipt, summary: AgentWorkspaceGitStateSummary): void {
    const atRisk = receipt.repos.filter(repo => repo.dirtyFiles !== 0 || repo.unpushedCommits !== 0);
    if (!atRisk.length && receipt.error) {
      this.logger.warn(`[AgentWorkspaceGitState] ${ containerName } git state unknown: ${ receipt.error } receipt=${ summary.receiptPath }`);
      return;
    }
    if (!atRisk.length) {
      this.logger.info(`[AgentWorkspaceGitState] ${ containerName } repos=${ summary.repos } clean receipt=${ summary.receiptPath }`);
      return;
    }
    const detail = atRisk.map(repo => `${ repo.path } branch=${ repo.branch ?? '(detached)' } dirty=${ repo.dirtyFiles } unpushed=${ repo.unpushedCommits }`).join('; ');
    this.logger.warn(`[AgentWorkspaceGitState] ${ containerName } has unpushed or uncommitted work: ${ detail }`);
  }

  private withDeadline<T>(work: Promise<T>, label: string, budgetMs: number): Promise<T> {
    const ms = Math.max(0, budgetMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${ label } timed out: the ${ this.timeoutMs } ms git-state deadline left ${ ms } ms`)), ms);
      (timer as { unref?: () => void }).unref?.();
    });
    work.catch(() => {});
    return Promise.race([work, deadline]).finally(() => { if (timer) clearTimeout(timer) });
  }

  private message(error: unknown): string {
    const text = (error as Error)?.message ?? String(error);
    return text.slice(0, 500);
  }
}
