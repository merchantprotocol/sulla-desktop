// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'node:crypto';
import * as path from 'node:path';

/** File name of the git-state receipt inside `<GUEST_CONVERSATIONS_ROOT>/<hash>/` (shared contract with the pruner). */
export const WORKSPACE_GIT_STATE_FILE = '.workspace-git-state.json';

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
  /** Fetch URL of the upstream's remote (or origin), credentials stripped. Absent in receipts written before C3. */
  remoteUrl?:      string | null;
}

/** Exact on-disk shape of `.workspace-git-state.json`. A missing file means the state is unknown. */
export interface AgentWorkspaceGitStateReceipt {
  version:       1;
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
  workspaceRoot:  string;
  jobId:          string | null;
  taskIndex:      number | null;
  persistenceKind: AgentPersistenceKind | null;
}

/**
 * Shell run inside the container. It lists git repos under the workspace (`$1`), /tmp and the
 * container user's $HOME (depth <= 4, same filesystem only, skipping node_modules), de-duplicated,
 * and prints one tab-separated `R` line per repo. GIT_OPTIONAL_LOCKS=0 keeps `git status` from
 * rewriting the index, so the probe changes nothing it inspects. A count that fails prints -1.
 */
const GIT_STATE_SCRIPT = [
  'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0',
  'g() { git -c safe.directory="*" -c core.fsmonitor=false "$@"; }',
  'for root in "$1" /tmp "${HOME:-}"; do',
  '  [ -n "$root" ] && [ -d "$root" ] || continue',
  '  find "$root" -xdev -maxdepth 4 -name node_modules -prune -o -name .git -print -prune 2>/dev/null',
  'done | sort -u | while IFS= read -r marker; do',
  '  d=$(dirname "$marker")',
  '  cd "$d" 2>/dev/null || continue',
  '  branch=$(g symbolic-ref --quiet --short HEAD 2>/dev/null || true)',
  '  head=$(g rev-parse --verify --quiet HEAD 2>/dev/null || true)',
  '  upstream=$(g rev-parse --abbrev-ref --symbolic-full-name "@{u}" 2>/dev/null || true)',
  '  if out=$(g status --porcelain 2>/dev/null); then dirty=$(printf "%s" "$out" | grep -c . || true); else dirty=-1; fi',
  '  if [ -z "$head" ]; then unpushed=0',
  '  elif [ -n "$upstream" ]; then unpushed=$(g rev-list --count "@{u}..HEAD" 2>/dev/null) || unpushed=-1',
  '  else unpushed=$(g rev-list --count HEAD --not --remotes 2>/dev/null) || unpushed=-1; fi',
  '  remote_name=${upstream%%/*}; [ -n "$upstream" ] || remote_name=origin',
  // Credentials never reach the receipt: strip any user:token@ from the URL.
  '  remote=$(g remote get-url "$remote_name" 2>/dev/null | sed -E "s#^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]*@#\\1#" || true)',
  '  printf "R\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$d" "$branch" "$head" "$upstream" "$dirty" "$unpushed" "$remote"',
  'done',
].join('\n');

/** Runs the script under `timeout` when the image has it; the caller's deadline bounds it either way. */
const GIT_STATE_WRAPPER = 'if command -v timeout >/dev/null 2>&1; then exec timeout "$1" sh -c "$2" sulla-git-state "$3"; else exec sh -c "$2" sulla-git-state "$3"; fi';

/** Parses the probe's `R` lines into repo states; counts of -1 are reported as unknown. */
export class AgentWorkspaceGitStateParser {
  parse(stdout: string): { repos: AgentWorkspaceGitRepoState[]; unknownCounts: string[] } {
    const repos: AgentWorkspaceGitRepoState[] = [];
    const unknownCounts: string[] = [];
    for (const line of stdout.split('\n')) {
      const fields = line.split('\t');
      if (fields[0] !== 'R' || (fields.length !== 7 && fields.length !== 8)) continue;
      const [, repoPath, branch, head, upstream, dirty, unpushed, remote] = fields;
      const dirtyFiles = this.count(dirty);
      const unpushedCommits = this.count(unpushed);
      if (dirtyFiles < 0 || unpushedCommits < 0) unknownCounts.push(repoPath);
      repos.push({
        path:     repoPath,
        branch:   branch || null,
        head:     head || null,
        dirtyFiles,
        unpushedCommits,
        upstream: upstream || null,
        remoteUrl: this.credentialFree(remote),
      });
    }
    return { repos, unknownCounts };
  }

  /** Defence in depth: the probe already strips userinfo; never let a credential through either way. */
  private credentialFree(value: string | undefined): string | null {
    const trimmed = (value ?? '').trim();
    if (!trimmed) return null;
    return trimmed.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@]*@/, '$1');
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
    const base = {
      version:         1 as const,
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
        ['sh', '-c', GIT_STATE_WRAPPER, 'sulla-git-state-wrapper', innerSeconds, GIT_STATE_SCRIPT, target.workspaceRoot],
        probeMs,
      ), 'git state probe', probeMs);
      const { repos, unknownCounts } = this.parser.parse(stdout);
      // Finding nothing is not proof of a clean checkout: the clone may live somewhere unscanned.
      const error = unknownCounts.length
        ? `git counts unavailable for: ${ unknownCounts.join(', ') }`
        : repos.length ? null : 'no git repositories found under the workspace, /tmp or $HOME';
      return { ...base, checkedAt: this.clock.now(), repos, error };
    } catch (error) {
      const message = this.message(error);
      this.logger.warn(`[AgentWorkspaceGitState] ${ target.containerName } git state unknown: ${ message }`);
      return { ...base, checkedAt: this.clock.now(), repos: [], error: message };
    }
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
