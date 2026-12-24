// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { BranchWriterBusyError } from './SharedWorkspaceErrors';
import { SHARED_WORKSPACES_ROOT, SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { JobLivenessProbe, WriterLease } from './SharedWorkspaceTypes';

const ABSENT = 'absent';

export interface StoredLease extends WriterLease {
  repo: string;
}

export interface LeaseAcquisition {
  lease:     StoredLease;
  /**
   * True only when no valid lease existed, or another job held it and the
   * liveness probe reported that job dead. False when this job re-acquires
   * its own lease: its own writer may be mid-commit, so its git locks are live.
   */
  tookOver:  boolean;
  /** This call created the lease; release it if the attach then fails. */
  created:   boolean;
}

/**
 * One writer per branch. A lease is a small JSON file in the repo's state
 * dir, changed only by compare-and-swap under a guest flock, so two Sulla
 * processes cannot both win. A lease whose job is gone (per the injected
 * liveness probe) is stale and may be taken over; a live one is never stolen.
 */
export class BranchWriterLeases {
  constructor(
    private readonly shell: WorkspaceContainerShell,
    private readonly liveness: JobLivenessProbe,
    private readonly instanceId: string,
    private readonly now: () => number = Date.now,
    private readonly lockWaitSeconds = 30,
  ) {}

  async acquire(layout: SharedWorkspaceLayout, branch: string, jobId: string): Promise<LeaseAcquisition> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.read(layout, branch);
      if (current.lease && current.lease.jobId !== jobId && await this.liveness.isJobAlive(current.lease.jobId)) {
        throw new BranchWriterBusyError(layout.repo, branch, current.lease.jobId);
      }
      const lease: StoredLease = {
        repo: layout.repo, branch, jobId, instance: this.instanceId,
        acquiredAt: current.lease?.jobId === jobId ? current.lease.acquiredAt : this.now(),
      };
      if (await this.swap(layout, branch, current.hash, JSON.stringify(lease))) {
        const own = current.lease?.jobId === jobId;
        return { lease, tookOver: !own, created: !own };
      }
      // Another process changed it between read and swap; re-read and decide again.
    }
    const holder = (await this.read(layout, branch)).lease;
    throw new BranchWriterBusyError(layout.repo, branch, holder?.jobId ?? 'unknown');
  }

  /** Removes the lease only if this job still holds it. */
  async release(layout: SharedWorkspaceLayout, branch: string, jobId: string): Promise<void> {
    const current = await this.read(layout, branch);
    if (current.lease?.jobId !== jobId) return;
    await this.swap(layout, branch, current.hash, '-');
  }

  async holder(layout: SharedWorkspaceLayout, branch: string): Promise<StoredLease | undefined> {
    return (await this.read(layout, branch)).lease;
  }

  /** Every lease in every shared workspace (detach by job id), or in one repo. */
  async list(layout?: SharedWorkspaceLayout): Promise<StoredLease[]> {
    const pattern = layout ? `${ layout.leasesDir }` : `${ SHARED_WORKSPACES_ROOT }/*/.sulla/leases`;
    const output = await this.shell.guestScript('sulla-ws-leases-list', [
      'for f in $1/*.json; do [ -f "$f" ] && [ ! -L "$f" ] || continue; cat "$f"; printf "\\n"; done',
    ].join('\n'), [pattern]);
    return output.split('\n').map(line => this.parse(line.trim())).filter((lease): lease is StoredLease => !!lease);
  }

  private async read(layout: SharedWorkspaceLayout, branch: string): Promise<{ hash: string; lease?: StoredLease }> {
    const output = await this.shell.guestScript('sulla-ws-lease-read', [
      'if [ -f "$1" ] && [ ! -L "$1" ]; then sha256sum < "$1" | cut -d" " -f1; cat "$1"; else echo absent; fi',
    ].join('\n'), [layout.leasePath(branch)]);
    const [hash, ...rest] = output.split('\n');
    if (hash.trim() === ABSENT) return { hash: ABSENT };
    // A corrupt lease (crash mid-write is impossible: writes are rename-atomic) is treated as stale.
    return { hash: hash.trim(), lease: this.parse(rest.join('\n').trim()) };
  }

  private parse(text: string): StoredLease | undefined {
    if (!text) return undefined;
    try {
      const value = JSON.parse(text) as Partial<StoredLease>;
      if (typeof value.jobId !== 'string' || typeof value.branch !== 'string' || typeof value.repo !== 'string') return undefined;
      return {
        repo: value.repo, branch: value.branch, jobId: value.jobId,
        instance: String(value.instance ?? ''), acquiredAt: Number(value.acquiredAt ?? 0),
      };
    } catch {
      return undefined;
    }
  }

  /** Compare-and-swap under the repo's lease flock. `next` of `-` deletes. */
  private async swap(layout: SharedWorkspaceLayout, branch: string, expected: string, next: string): Promise<boolean> {
    const result = await this.shell.guestScript('sulla-ws-lease-swap', [
      'set -eu',
      'path="$1"; expected="$2"; next="$3"',
      'cur=absent; if [ -f "$path" ]; then cur=$(sha256sum < "$path" | cut -d" " -f1); fi',
      '[ "$cur" = "$expected" ] || { echo conflict; exit 0; }',
      'if [ "$next" = "-" ]; then rm -f -- "$path"; else tmp="$path.$4"; printf "%s" "$next" > "$tmp"; mv -f -- "$tmp" "$path"; fi',
      'echo ok',
    ].join('\n'), [layout.leasePath(branch), expected, next, crypto.randomUUID()], {
      lock: { path: layout.leaseLock, mode: 'exclusive', waitSeconds: this.lockWaitSeconds },
    });
    return result.trim() === 'ok';
  }
}
