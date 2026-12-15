// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type {
  AgentWorkspaceSaveOutcome,
  AgentWorkspaceSaveRepoState,
  AgentWorkspaceSaverPort,
  SavedWorkspaceBundle,
  SavedWorkspaceReason,
  SavedWorkspaceRecord,
  SavedWorkspaceRecordWriter,
} from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveTypes';

import type { AgentContainerInventoryPort } from './AgentContainerInventory';
import { AGENT_PERSISTENCE_KIND_LABEL } from './AgentContainerInventory';
import type { AgentContainerRemovalOutcome, AgentContainerLifecycleState } from './AgentContainerLifecycleTypes';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

export interface AgentContainerSaveThenRemoveRequest {
  container: AgentContainerInventoryItem;
  state: AgentContainerLifecycleState;
  reason: SavedWorkspaceReason;
  jobId: string;
  taskIndex?: number;
  /** Re-reads durable job state and Docker state under the gate; false = the container changed, keep it. */
  stillRemovable(current: AgentContainerInventoryItem): Promise<boolean>;
}

export interface AgentContainerSaveThenRemoveDependencies {
  inventory: AgentContainerInventoryPort;
  saver: AgentWorkspaceSaverPort;
  records: SavedWorkspaceRecordWriter;
  gate: AgentWorkspaceRemovalGate;
  logger: AgentContainerPruneLogger;
  now?: () => number;
}

/**
 * The only way the lifecycle removes a container: under the per-hash gate,
 * re-check -> save to GitHub and verify -> write the durable record -> re-check
 * -> docker rm -v. Any failure keeps the container and logs one line; the next
 * pass retries. Absolute rule: nothing is removed unless its work is on GitHub
 * or recorded as the work itself. Any path excluded from a save is
 * unsaved work for every lifecycle state, so the container stays. When a push
 * is impossible for stopped/failed work (C5), or finished work under disk
 * pressure (C6 / legacy pressure), the repo is kept as a verified git bundle
 * next to the record; if that bundle cannot be written, verified, archived or
 * is over the cap, the container is kept. Parked containers (C2) are never
 * bundled: a failed push keeps them.
 * A launch queued on the gate after the save or after the record abandons
 * the removal (the work is already saved). Every step is idempotent, so an
 * app restart mid-removal is safe.
 */
export class AgentContainerSaveThenRemove {
  private readonly now: () => number;

  constructor(private readonly dependencies: AgentContainerSaveThenRemoveDependencies) {
    this.now = dependencies.now ?? Date.now;
  }

  gateKey(container: AgentContainerInventoryItem): string {
    return container.persistenceHash ?? `container-${ container.id.slice(0, 64) }`;
  }

  async remove(request: AgentContainerSaveThenRemoveRequest): Promise<AgentContainerRemovalOutcome> {
    const key = this.gateKey(request.container);
    const attempt = await this.dependencies.gate.tryRunExclusive(key, () => this.removeHeld(request, key), 'removal');
    if (!attempt.ran) {
      this.dependencies.logger.info(`Kept ${ request.container.name }: its workspace is held by a ${ attempt.heldBy } in progress; retrying next pass.`);
      return { status: 'skipped', reason: `gate-held-by-${ attempt.heldBy }` };
    }

    return attempt.value;
  }

  private async removeHeld(request: AgentContainerSaveThenRemoveRequest, key: string): Promise<AgentContainerRemovalOutcome> {
    const name = request.container.name;
    const current = await this.reinspect(request.container);
    if (!current) {
      this.dependencies.logger.info(`Skipped ${ name }: the container is already gone (removed outside Sulla?); nothing to remove.`);
      return { status: 'skipped', reason: 'container-disappeared' };
    }
    if (current.running || !await request.stillRemovable(current)) {
      this.dependencies.logger.info(`Kept ${ name }: it was woken or changed before removal.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }

    let saved: AgentWorkspaceSaveOutcome;
    try {
      saved = await this.dependencies.saver.save(
        { containerId: current.id, containerName: name, persistenceHash: key },
        { bundleOnPushFailure: this.bundleAllowed(request), failOnExcludedFiles: true },
      );
    } catch (error) {
      saved = { ok: false, reason: `save threw: ${ String(error) }`, states: [] };
    }

    if (!saved.ok) {
      this.dependencies.logger.warn(`Kept ${ name } (${ request.reason }): its work is not safely on GitHub or in a verified bundle — ${ saved.reason }. Nothing was removed; retrying next pass.`);
      return { status: 'skipped', reason: 'save-failed' };
    }
    if (saved.excluded?.length) {
      this.dependencies.logger.warn(`Kept ${ name } (${ request.reason }): the saver reported excluded work paths despite success. Nothing was removed; retrying next pass.`);
      return { status: 'skipped', reason: 'save-failed' };
    }
    if (this.launchQueued(key, name, 'after the save')) return { status: 'skipped', reason: 'launch-waiting' };
    const bundles = saved.bundles ?? [];
    const notes = this.unsavedNotes(bundles, saved.states);
    const record: SavedWorkspaceRecord = {
      ...this.record(request, current, key, saved.repos),
      ...(bundles.length ? { bundles } : {}),
      ...(notes ? { unsavedNotes: notes } : {}),
    };

    try {
      await this.dependencies.records.write(record);
    } catch (error) {
      this.dependencies.logger.warn(`Kept ${ name }: could not write its saved-workspace record (${ String(error) }). Nothing was removed; retrying next pass.`);
      return { status: 'skipped', reason: 'record-write-failed' };
    }

    if (this.launchQueued(key, name, 'after writing its record')) return { status: 'skipped', reason: 'launch-waiting' };
    const beforeRemove = await this.reinspect(current);
    if (!beforeRemove) return { status: 'skipped', reason: 'container-disappeared' };
    if (beforeRemove.running) {
      this.dependencies.logger.info(`Kept ${ name }: it started again during the save; its record stays for the next pass.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }
    if (!this.sameInspectedRun(current, beforeRemove)) {
      this.dependencies.logger.info(`Kept ${ name }: its StartedAt or FinishedAt state changed during the save; its record stays for the next pass.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }
    try {
      await this.dependencies.inventory.removeStopped(current.id);
    } catch (error) {
      this.dependencies.logger.warn(`Kept ${ name }: docker rm -v failed after saving: ${ String(error) }`);
      return { status: 'skipped', reason: 'remove-failed' };
    }
    const pushedNote = `saved ${ record.repos.map(repo => `${ repo.relativePath }@${ repo.branch }:${ repo.head.slice(0, 12) }`).join(', ') || 'no repos' }`;
    const bundleNote = bundles.map(bundle => `; bundled ${ bundle.relativePath }@${ bundle.branch }:${ bundle.head.slice(0, 12) } (${ bundle.bytes } bytes) at ${ bundle.path }`).join('');
    this.dependencies.logger.info(`Removed agent container ${ name } (${ request.reason }) after ${ pushedNote }${ bundleNote }; SizeRw=${ String(beforeRemove.sizeRwBytes ?? current.sizeRwBytes) }`);

    return {
      status: 'removed',
      saved: bundles.length ? 'bundled' : 'pushed',
      sizeRwBytes: beforeRemove.sizeRwBytes ?? current.sizeRwBytes,
      savedAtMs: Date.parse(record.savedAt),
    };
  }

  /**
   * A wake queued on the gate wins: the work is already pushed (or bundled),
   * so keeping the container costs nothing and spares the wake a re-clone.
   */
  private launchQueued(key: string, name: string, when: string): boolean {
    if (!this.dependencies.gate.hasWaiter(key)) return false;
    this.dependencies.logger.info(`Kept ${ name }: a launch is waiting on its workspace ${ when }; abandoning this removal (its work is saved).`);

    return true;
  }

  private async reinspect(container: AgentContainerInventoryItem): Promise<AgentContainerInventoryItem | undefined> {
    try {
      return await this.dependencies.inventory.inspect(container.id);
    } catch {
      return undefined;
    }
  }

  private sameInspectedRun(before: AgentContainerInventoryItem, after: AgentContainerInventoryItem): boolean {
    const sameFinishedAt = before.finishedAt !== undefined || after.finishedAt !== undefined
      ? before.finishedAt === after.finishedAt
      : before.finishedAtMs === after.finishedAtMs;

    return before.startedAt === after.startedAt && sameFinishedAt;
  }

  private record(
    request: AgentContainerSaveThenRemoveRequest,
    container: AgentContainerInventoryItem,
    key: string,
    repos: SavedWorkspaceRecord['repos'],
  ): SavedWorkspaceRecord {
    const threadId = container.labels['com.sulla.thread-id'];
    return {
      persistenceHash: key,
      kind: container.labels[AGENT_PERSISTENCE_KIND_LABEL] === 'conversation' ? 'conversation' : 'delegated',
      jobId: request.jobId,
      ...(request.taskIndex !== undefined ? { taskIndex: request.taskIndex } : {}),
      ...(threadId ? { threadId } : {}),
      repos,
      savedAt: new Date(this.now()).toISOString(),
      reason: request.reason,
    };
  }

  /**
   * Bundling is only for work whose agent will not come back to it on its own:
   * stopped/failed tasks (C5), and finished tasks under disk pressure (C6 and
   * the legacy pressure path). Parked work (C2) is never bundled.
   */
  bundleAllowed(request: Pick<AgentContainerSaveThenRemoveRequest, 'state' | 'reason'>): boolean {
    if (request.state === 'stopped' || request.state === 'failed') return true;
    return request.state === 'finished' && request.reason === 'low-disk';
  }

  /** Human summary only: what is in bundles rather than on GitHub. */
  private unsavedNotes(bundles: SavedWorkspaceBundle[], states: AgentWorkspaceSaveRepoState[]): string | undefined {
    const parts: string[] = [];
    if (bundles.length) {
      const lines = bundles.map(bundle => {
        const state = states.find(item => item.relativePath === bundle.relativePath);
        const before = state ? ` dirty=${ state.dirtyFiles } unpushed=${ state.unpushedCommits }` : '';
        return `${ bundle.relativePath } branch=${ bundle.branch } head=${ bundle.head.slice(0, 12) }${ before } (push impossible: ${ bundle.pushFailure }) -> bundle ${ bundle.path }`;
      });
      parts.push(`Not on GitHub; kept as verified git bundles: ${ lines.join('; ') }`);
    }

    return parts.length ? parts.join('. ').slice(0, 4_000) : undefined;
  }
}
