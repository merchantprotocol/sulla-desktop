// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type {
  AgentWorkspaceSaveOutcome,
  AgentWorkspaceSaveRepoState,
  AgentWorkspaceSaverPort,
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
 * pass retries. Stopped/failed work that cannot be pushed is removed only
 * after its git state was read and recorded as unsavedNotes (C5).
 * Every step is idempotent, so an app restart mid-removal is safe.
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
      saved = await this.dependencies.saver.save({ containerId: current.id, containerName: name, persistenceHash: key });
    } catch (error) {
      saved = { ok: false, reason: `save threw: ${ String(error) }`, states: [] };
    }

    const terminalWithoutWork = request.state === 'stopped' || request.state === 'failed';
    let record: SavedWorkspaceRecord;
    if (saved.ok) {
      record = this.record(request, current, key, saved.repos);
    } else if (terminalWithoutWork && saved.states.length > 0) {
      record = { ...this.record(request, current, key, []), unsavedNotes: this.unsavedNotes(saved.reason, saved.states) };
    } else {
      this.dependencies.logger.warn(`Kept ${ name } (${ request.reason }): its work is not safely on GitHub — ${ saved.reason }. Nothing was removed; retrying next pass.`);
      return { status: 'skipped', reason: 'save-failed' };
    }

    try {
      await this.dependencies.records.write(record);
    } catch (error) {
      this.dependencies.logger.warn(`Kept ${ name }: could not write its saved-workspace record (${ String(error) }). Nothing was removed; retrying next pass.`);
      return { status: 'skipped', reason: 'record-write-failed' };
    }

    const beforeRemove = await this.reinspect(current);
    if (!beforeRemove) return { status: 'skipped', reason: 'container-disappeared' };
    if (beforeRemove.running) {
      this.dependencies.logger.info(`Kept ${ name }: it started again during the save; its record stays for the next pass.`);
      return { status: 'skipped', reason: 'recheck-not-removable' };
    }
    try {
      await this.dependencies.inventory.removeStopped(current.id);
    } catch (error) {
      this.dependencies.logger.warn(`Kept ${ name }: docker rm -v failed after saving: ${ String(error) }`);
      return { status: 'skipped', reason: 'remove-failed' };
    }
    const saveNote = saved.ok
      ? `saved ${ record.repos.map(repo => `${ repo.relativePath }@${ repo.branch }:${ repo.head.slice(0, 12) }`).join(', ') || 'no repos' }`
      : `recorded unsaved work: ${ record.unsavedNotes }`;
    this.dependencies.logger.info(`Removed agent container ${ name } (${ request.reason }) after ${ saveNote }; SizeRw=${ String(beforeRemove.sizeRwBytes ?? current.sizeRwBytes) }`);

    return { status: 'removed', saved: saved.ok ? 'pushed' : 'recorded-unsaved', sizeRwBytes: beforeRemove.sizeRwBytes ?? current.sizeRwBytes };
  }

  private async reinspect(container: AgentContainerInventoryItem): Promise<AgentContainerInventoryItem | undefined> {
    try {
      return await this.dependencies.inventory.inspect(container.id);
    } catch {
      return undefined;
    }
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

  private unsavedNotes(reason: string, states: AgentWorkspaceSaveRepoState[]): string {
    const repos = states.map(state => `${ state.relativePath } branch=${ state.branch ?? '(detached)' } head=${ state.head?.slice(0, 12) ?? 'none' } dirty=${ state.dirtyFiles } unpushed=${ state.unpushedCommits }`);
    return `Push impossible (${ reason }). Lost with the container: ${ repos.join('; ') }`.slice(0, 4_000);
  }
}
