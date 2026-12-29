// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';

import type { AgentContainerGitSafetyPort, AgentContainerGitSafetyVerdict } from './AgentContainerGitSafetyGate';
import type { AgentContainerInventoryPort } from './AgentContainerInventory';
import type { AgentContainerRemovalOutcome } from './AgentContainerLifecycleTypes';
import type { AgentContainerRecoveryBackupBackoffPort } from './AgentContainerPrunePersistence';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type { AgentContainerInventoryItem, AgentContainerRecoveryBackupFailureCode } from './AgentContainerPruneTypes';
import { AgentContainerRecoveryBackupError } from './AgentContainerRecoveryBackup';

export interface AgentContainerRemovalRequest {
  container: AgentContainerInventoryItem;
  /** Why the pass removes it (parked/finished/stopped/failed/low-disk/legacy path); logged only. */
  reason: string;
  /** True when the pass is reclaiming space under low disk / pressure. */
  lowDisk?: boolean;
  /** Re-reads durable job state for the re-inspected container under the gate; false = it changed, keep it. */
  stillRemovable(current: AgentContainerInventoryItem): Promise<boolean>;
}

export interface AgentContainerRecoveryBackupPort {
  create(container: AgentContainerInventoryItem): Promise<{ path: string; repositories: number }>;
  /** Deletes a backup this remover made for a container it then kept (the container still holds the work). */
  discard(path: string): Promise<void>;
}

/** The git proof for one stopped run: clean, or a verified recovery backup of exactly that run. */
type AgentContainerRemovalSafety = { safe: true; proof?: string; backupPath?: string };

/** Outcome of a gated workspace-directory removal attempt. */
export type AgentWorkspaceRemovalAttempt<T> = { ran: true; value: T } | { ran: false; reason: string };

export interface AgentContainerRemoverDependencies {
  gate: Pick<AgentWorkspaceRemovalGate, 'hasWaiter' | 'tryRunExclusive'>;
  logger: AgentContainerPruneLogger;
  /** Needed for container removal; the workspace sweep only uses the gate. */
  inventory?: Pick<AgentContainerInventoryPort, 'inspect' | 'removeStopped'>;
  /**
   * Proves the container's git work is pushed before `docker rm -v` destroys
   * its writable layer. Absent = git state unknown = every container is kept.
   */
  gitSafety?: AgentContainerGitSafetyPort;
  /** Required when Git state is unsafe or unknown; removal requires a verified recovery snapshot. */
  recoveryBackup?: AgentContainerRecoveryBackupPort;
  /** Persisted per-run backoff so repeated recovery-backup failures do not churn every pass. */
  recoveryBackupBackoff?: AgentContainerRecoveryBackupBackoffPort;
}

/**
 * The one place agent containers and their conversation-workspace directories
 * are removed. Every removal runs under the shared per-persistence-hash gate,
 * so it is serialised with launches/wakes of the same hash, and never queues:
 * a hash already held (a launch in progress) is skipped until the next pass.
 * Inside the gate, right before the destructive step, it re-checks that no
 * launch is waiting on the hash and that the container is still stopped and
 * still removable, and that its git state is proven clean (the checkout lives
 * in the writable layer, so unpushed or unknown work keeps the container).
 * The slow part of the git check (the offline probe, up to minutes) runs BEFORE
 * the gate is taken, so a wake of the same agent never waits behind it; inside
 * the gate the check is asked again for the same stopped run, which re-reads
 * the receipt and the probe's per-run cached answer. There is no save step: a parked agent whose container was
 * removed simply gets a fresh container on wake.
 */
export class AgentContainerRemover {
  constructor(private readonly dependencies: AgentContainerRemoverDependencies) {}

  gateKey(container: AgentContainerInventoryItem): string {
    return container.persistenceHash ?? `container-${ container.id.slice(0, 64) }`;
  }

  /** Drops persisted recovery-backup backoff entries for containers no longer present in Docker inventory. */
  async retainRecoveryBackupBackoff(currentContainerIds: Iterable<string>): Promise<void> {
    const retainOnly = this.dependencies.recoveryBackupBackoff?.retainOnly;
    if (!retainOnly) return;
    try {
      await retainOnly.call(this.dependencies.recoveryBackupBackoff, currentContainerIds);
    } catch (error) {
      this.dependencies.logger.warn(`Could not prune stale recovery-backup backoff entries: ${ String(error) }`);
    }
  }

  /** Re-inspect -> re-check -> docker rm -v, all under the gate. Any doubt keeps the container. */
  async remove(request: AgentContainerRemovalRequest): Promise<AgentContainerRemovalOutcome> {
    const name = request.container.name;
    const key = this.gateKey(request.container);
    if (this.dependencies.gate.hasWaiter(key)) {
      this.dependencies.logger.info(`Kept ${ name }: a launch is waiting on its workspace; retrying next pass.`);
      return { status: 'skipped', reason: 'launch-waiting' };
    }
    // Slow proof outside the gate; the offline probe caches its answer for this exact stopped run.
    const early = await this.prepareSafety(request);
    if (!early.safe) {
      if (!early.quiet) this.dependencies.logger.warn(`Kept ${ name } (${ early.reason }): ${ early.message }`);
      return { status: 'skipped', reason: early.reason };
    }
    const attempt = await this.dependencies.gate.tryRunExclusive(key, () => this.removeHeld(request, key, early), 'removal');
    const outcome: AgentContainerRemovalOutcome = attempt.ran ? attempt.value : { status: 'skipped', reason: `gate-held-by-${ attempt.heldBy }` };
    if (!attempt.ran) this.dependencies.logger.info(`Kept ${ name }: its workspace is held by a ${ attempt.heldBy } in progress; retrying next pass.`);
    // A kept container still holds its own work, so the backup made for removing it is only disk.
    if (outcome.status !== 'removed' && early.backupPath) await this.discardBackup(name, early.backupPath);

    return outcome;
  }

  /**
   * Runs one workspace-directory removal under the gate. `work` receives
   * `stillWanted`, which the guest calls immediately before the rename to
   * confirm no launch has queued on the hash since the deep scan.
   */
  async removeWorkspace<T>(hash: string, work: (stillWanted: () => boolean) => Promise<T>): Promise<AgentWorkspaceRemovalAttempt<T>> {
    const gate = this.dependencies.gate;
    if (gate.hasWaiter(hash)) return { ran: false, reason: 'workspace-removal-waiter-pending' };
    let waiterArrived = false;
    const attempt = await gate.tryRunExclusive(hash, async() => {
      // A launch can queue after tryRunExclusive reserves this hash but before this callback runs.
      if (gate.hasWaiter(hash)) {
        waiterArrived = true;
        return undefined;
      }
      return { value: await work(() => !gate.hasWaiter(hash)) };
    }, 'removal');
    if (!attempt.ran) return { ran: false, reason: gate.hasWaiter(hash) ? 'workspace-removal-waiter-pending' : 'workspace-removal-gate-held' };
    if (waiterArrived || !attempt.value) return { ran: false, reason: 'workspace-removal-waiter-pending' };

    return { ran: true, value: attempt.value.value };
  }

  private async removeHeld(request: AgentContainerRemovalRequest, key: string, safety: AgentContainerRemovalSafety): Promise<AgentContainerRemovalOutcome> {
    const inventory = this.dependencies.inventory;
    const name = request.container.name;
    if (!inventory) return { status: 'skipped', reason: 'remover-has-no-inventory' };
    const current = await this.reinspect(request.container);
    if (!current) {
      this.dependencies.logger.info(`Skipped ${ name }: the container is already gone (removed outside Sulla?); nothing to remove.`);
      return { status: 'skipped', reason: 'container-disappeared' };
    }
    if (current.running || !this.sameInspectedRun(request.container, current) || !await request.stillRemovable(current)) {
      this.dependencies.logger.info(`Kept ${ name }: it was woken or changed before removal.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }
    // A verified backup already covers this same stopped run (proven above), so the git check is not
    // repeated under the gate. Without one, ask again: it re-reads the receipt and the probe's cached
    // per-run answer, and a receipt that turned unsafe since keeps the container.
    let gitSafety: AgentContainerGitSafetyVerdict = safety;
    if (!safety.backupPath) {
      gitSafety = await this.checkGitSafety(current);
      if (!gitSafety.safe) {
        this.dependencies.logger.warn(`Kept ${ name } (${ gitSafety.reason }): ${ gitSafety.message }`);
        return { status: 'skipped', reason: gitSafety.reason };
      }
    }
    // The git proof only covers the run it inspected, so the container must still be that same
    // stopped run right before docker rm -v.
    const confirmed = await this.reinspect(current);
    if (!confirmed) {
      this.dependencies.logger.info(`Skipped ${ name }: the container disappeared during the git check; nothing to remove.`);
      return { status: 'skipped', reason: 'container-disappeared' };
    }
    if (confirmed.running || !this.sameInspectedRun(current, confirmed)) {
      this.dependencies.logger.info(`Kept ${ name }: it was started again during the git check; its git proof no longer applies.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }
    if (this.dependencies.gate.hasWaiter(key)) {
      this.dependencies.logger.info(`Kept ${ name }: a launch queued on its workspace during the re-check; abandoning this removal.`);
      return { status: 'skipped', reason: 'launch-waiting' };
    }
    // R0, last word: a chat or job that resumed during the checks above (its launch may not have
    // reached the gate yet) is live now, so liveness and durable state are read once more.
    if (!await request.stillRemovable(confirmed)) {
      this.dependencies.logger.info(`Kept ${ name }: its chat or job became live during the re-check.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }
    // stillRemovable awaits durable and guest reads, so a launch can queue on the gate meanwhile.
    // Read the gate again with no await between this check and docker rm -v.
    if (this.dependencies.gate.hasWaiter(key)) {
      this.dependencies.logger.info(`Kept ${ name }: a launch queued on its workspace during the final re-check; abandoning this removal.`);
      return { status: 'skipped', reason: 'launch-waiting' };
    }
    try {
      await inventory.removeStopped(confirmed.id);
    } catch (error) {
      this.dependencies.logger.warn(`Kept ${ name }: docker rm -v failed: ${ String(error) }`);
      return { status: 'skipped', reason: 'remove-failed' };
    }
    if (this.dependencies.recoveryBackupBackoff) {
      await this.dependencies.recoveryBackupBackoff.clear(confirmed).catch(error => {
        this.dependencies.logger.warn(`Could not clear recovery-backup backoff for ${ name }: ${ String(error) }`);
      });
    }
    const sizeRwBytes = current.sizeRwBytes ?? request.container.sizeRwBytes;
    const jobId = confirmed.labels['com.sulla.job-id'] ?? 'unknown';
    const proof = gitSafety.safe && gitSafety.proof ? `; git ${ gitSafety.proof }` : '';
    const backupPath = safety.backupPath;
    this.dependencies.logger.info(`Removed agent container name=${ name } job=${ jobId } reason=${ request.reason } freedBytes=${ String(sizeRwBytes) } backupPath=${ backupPath ?? 'none (git clean)' }${ proof }`);

    return { status: 'removed', sizeRwBytes, ...(backupPath ? { backupPath } : {}) };
  }

  /**
   * Unsafe or unknown Git state can be removed only after every listed repository is backed up and
   * verified. The backup is slow and writes to the data disk, so it runs only for a container that
   * is still removable right now (a woken or live one is skipped before any copy).
   */
  private async prepareSafety(request: AgentContainerRemovalRequest): Promise<AgentContainerRemovalSafety | { safe: false; reason: string; message: string; quiet?: boolean }> {
    const container = request.container;
    const verdict = await this.checkGitSafety(container);
    if (verdict.safe) return verdict;
    const backup = this.dependencies.recoveryBackup;
    if (!backup) return { safe: false, reason: verdict.reason, message: `${ verdict.message }; no recovery backup is wired` };
    if (!await request.stillRemovable(container)) return { safe: false, reason: 'recheck-not-removable', message: 'its chat or job is live or changed; no backup taken' };
    const backoff = this.dependencies.recoveryBackupBackoff;
    const lowDisk = request.lowDisk === true;
    if (backoff) {
      try {
        const active = await backoff.activeFor(container, { lowDisk });
        if (active) {
          return {
            safe: false,
            reason: 'recovery-backup-backoff',
            message: `${ verdict.message }; recovery backup backed off until ${ new Date(active.nextRetryAtMs).toISOString() } (attempt #${ active.failures }: ${ active.reason })`,
            quiet: true,
          };
        }
      } catch (error) {
        this.dependencies.logger.warn(`Could not read recovery-backup backoff for ${ container.name }: ${ String(error) }`);
      }
    }
    try {
      const result = await backup.create(container);
      if (!result.path || result.repositories < 1) throw new Error('backup did not verify every repository');
      if (backoff) {
        await backoff.clear(container).catch(error => {
          this.dependencies.logger.warn(`Could not clear recovery-backup backoff for ${ container.name }: ${ String(error) }`);
        });
      }
      return { safe: true, proof: `recovery backup verified for ${ result.repositories } repositories`, backupPath: result.path };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const failureCode: AgentContainerRecoveryBackupFailureCode = error instanceof AgentContainerRecoveryBackupError
        ? error.failureCode
        : 'unknown';
      let quiet = false;
      let suffix = '';
      if (backoff) {
        try {
          const recorded = await backoff.recordFailure(container, detail, { lowDisk, failureCode });
          quiet = recorded.alreadyLogged;
          suffix = ` (attempt #${ recorded.failures }; next retry at ${ new Date(recorded.nextRetryAtMs).toISOString() })`;
        } catch (backoffError) {
          this.dependencies.logger.warn(`Could not persist recovery-backup backoff for ${ container.name }: ${ String(backoffError) }`);
        }
      }
      return { safe: false, reason: 'recovery-backup-failed', message: `${ verdict.message }; recovery backup failed: ${ detail }${ suffix }`, quiet };
    }
  }

  private async discardBackup(name: string, path: string): Promise<void> {
    try {
      await this.dependencies.recoveryBackup?.discard(path);
    } catch (error) {
      this.dependencies.logger.warn(`Kept ${ name }; its unused recovery backup ${ path } could not be deleted: ${ String(error) }`);
    }
  }

  /** Any failure or a missing gate counts as unknown git state, which keeps the container. */
  private async checkGitSafety(container: AgentContainerInventoryItem): Promise<AgentContainerGitSafetyVerdict> {
    const gitSafety = this.dependencies.gitSafety;
    if (!gitSafety) return { safe: false, reason: 'git-state-unknown', message: 'no git-safety check is wired; keeping every container' };
    try {
      return await gitSafety.check(container);
    } catch (error) {
      return { safe: false, reason: 'git-state-unknown', message: `git-safety check failed: ${ String(error) }` };
    }
  }

  private async reinspect(container: AgentContainerInventoryItem): Promise<AgentContainerInventoryItem | undefined> {
    try {
      return await this.dependencies.inventory?.inspect(container.id);
    } catch {
      return undefined;
    }
  }

  /** Same container run as when the pass assessed it: a restart in between changes StartedAt/FinishedAt. */
  private sameInspectedRun(before: AgentContainerInventoryItem, after: AgentContainerInventoryItem): boolean {
    const sameFinishedAt = before.finishedAt !== undefined || after.finishedAt !== undefined
      ? before.finishedAt === after.finishedAt
      : before.finishedAtMs === after.finishedAtMs;

    return before.startedAt === after.startedAt && sameFinishedAt;
  }
}
