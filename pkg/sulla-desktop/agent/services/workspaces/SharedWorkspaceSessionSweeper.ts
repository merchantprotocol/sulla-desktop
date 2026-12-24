// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SharedWorkspaceSessionId, SharedWorkspaceSessionRoots } from './SharedWorkspaceSession';
import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { JobLivenessProbe, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

/** Called on every ensure; SharedWorkspaceRegistry depends only on this. */
export interface SharedWorkspaceSessionSweep {
  /** `slowPath`: the ensure just prepared or started the container (always sweeps). */
  afterEnsure(layout: SharedWorkspaceLayout, slowPath: boolean): Promise<number>;
}

export interface SharedWorkspaceSessionSweeperOptions {
  guest:       WorkspaceGuestCommands;
  liveness:    JobLivenessProbe;
  /** Fast-path ensures sweep at most this often per repo. Default 10 minutes. */
  intervalMs?: number;
  now?:        () => number;
}

/** One leftover dir: which parent it is in, its name, and the holder it belongs to. */
interface SessionLeftover {
  kind:     'secret' | 'provider-files' | 'session';
  name:     string;
  holderId: string;
}

/**
 * Removes what crashed shared sessions leave behind (S2 plan §4 step 5):
 * per-session secret dirs (`ws-<slug>/<sessionId>.<jti>`), provider-file dirs
 * (`ws-<slug>/<sessionId>.XXXXXXXX`) and session homes
 * (`<state>/agents/<sessionId>`), but only for holders the liveness probe
 * reports dead. A probe error counts as alive (JobRegistryLiveness), so a
 * sweep can only ever leave too much behind, never delete a live session.
 *
 * Never touches worktrees or leases (BranchWorktreeManager owns those), and
 * names that do not parse as a session dir are ignored, never removed.
 * Runs on every slow-path ensure, and at most every `intervalMs` per repo on
 * the fast path; one sweep per repo at a time.
 */
export class SharedWorkspaceSessionSweeper implements SharedWorkspaceSessionSweep {
  private readonly lastSweptAt = new Map<string, number>();
  private readonly running = new Map<string, Promise<number>>();
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(private readonly options: SharedWorkspaceSessionSweeperOptions) {
    this.intervalMs = options.intervalMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
  }

  async afterEnsure(layout: SharedWorkspaceLayout, slowPath: boolean): Promise<number> {
    const last = this.lastSweptAt.get(layout.repo);
    if (!slowPath) {
      // The first fast-path ensure in a process only starts the clock, so a join (W2) never pays for a sweep.
      if (last === undefined) {
        this.lastSweptAt.set(layout.repo, this.now());
        return 0;
      }
      if (this.now() - last < this.intervalMs) return 0;
    }
    return this.sweep(layout);
  }

  /** Sweep now (single-flighted per repo). Returns how many leftover dirs were removed. */
  async sweep(layout: SharedWorkspaceLayout): Promise<number> {
    const inFlight = this.running.get(layout.repo);
    if (inFlight) return inFlight;
    this.lastSweptAt.set(layout.repo, this.now());
    const run = this.sweepNow(layout).finally(() => this.running.delete(layout.repo));
    this.running.set(layout.repo, run);
    return run;
  }

  private async sweepNow(layout: SharedWorkspaceLayout): Promise<number> {
    const roots = SharedWorkspaceSessionRoots.forLayout(layout);
    const leftovers = await this.list(roots);
    if (leftovers.length === 0) return 0;
    const dead = await this.deadHolders(leftovers);
    const doomed = leftovers.filter(leftover => dead.has(leftover.holderId));
    if (doomed.length === 0) return 0;
    const args = doomed.flatMap(leftover => [leftover.kind, leftover.name]);
    await this.options.guest.run(['sh', '-c', [
      'set -u',
      'secrets="$1"; files="$2"; sessions="$3"; shift 3',
      'while [ "$#" -ge 2 ]; do',
      '  kind="$1"; name="$2"; shift 2',
      '  case "$name" in sulla-wss-*) ;; *) continue ;; esac',
      '  case "$name" in */*|.|..) continue ;; esac',
      '  case "$kind" in',
      '    secret) d="$secrets/$name"; [ -d "$d" ] && [ ! -L "$d" ] && { sudo find "$d" -maxdepth 1 -type f -delete; sudo rmdir "$d"; } ;;',
      '    provider-files) d="$files/$name"; [ -d "$d" ] && [ ! -L "$d" ] && sudo rm -rf -- "$d" ;;',
      '    session) d="$sessions/$name"; [ -d "$d" ] && [ ! -L "$d" ] && sudo rm -rf -- "$d" ;;',
      '  esac',
      'done',
      'exit 0',
    ].join('\n'), 'sulla-wss-sweep', roots.secretsParent, roots.providerFilesParent, roots.sessionsDir, ...args]);
    return doomed.length;
  }

  private async list(roots: SharedWorkspaceSessionRoots): Promise<SessionLeftover[]> {
    const out = await this.options.guest.run(['sh', '-c', [
      'for pair in "secret:$1" "provider-files:$2" "session:$3"; do',
      '  kind=${pair%%:*}; dir=${pair#*:}',
      '  [ -d "$dir" ] || continue',
      '  sudo find "$dir" -mindepth 1 -maxdepth 1 -type d -name "sulla-wss-*" -printf "$kind\\t%f\\n" 2>/dev/null || true',
      'done',
    ].join('\n'), 'sulla-wss-list', roots.secretsParent, roots.providerFilesParent, roots.sessionsDir]);
    const leftovers: SessionLeftover[] = [];
    for (const line of out.split('\n')) {
      const [kind, name] = line.trim().split('\t');
      if (kind !== 'secret' && kind !== 'provider-files' && kind !== 'session') continue;
      if (!name || !/^[A-Za-z0-9_.-]+$/.test(name)) continue;
      // A session home is exactly `<sessionId>`; secret and provider-file dirs carry a `.<suffix>`.
      if ((kind === 'session') === name.includes('.')) continue;
      const owner = SharedWorkspaceSessionId.parse(name);
      if (owner) leftovers.push({ kind, name, holderId: owner.holderId });
    }
    return leftovers;
  }

  private async deadHolders(leftovers: SessionLeftover[]): Promise<Set<string>> {
    const holders = [...new Set(leftovers.map(leftover => leftover.holderId))];
    const checks = await Promise.all(holders.map(async holder => {
      try {
        return { holder, alive: await this.options.liveness.isJobAlive(holder) };
      } catch {
        return { holder, alive: true };
      }
    }));
    return new Set(checks.filter(check => !check.alive).map(check => check.holder));
  }
}
