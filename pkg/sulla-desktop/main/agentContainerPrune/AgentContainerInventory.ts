// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem, AgentWorkspaceContainerReference } from './AgentContainerPruneTypes';
import { PersistenceKeyHasher } from './AgentWorkspacePersistenceKeyHasher';

export interface AgentContainerDockerCommandPort {
  run(args: string[]): Promise<string>;
}

export interface AgentContainerInventoryPort {
  listAgentContainers(): Promise<AgentContainerInventoryItem[]>;
  inspect(id: string): Promise<AgentContainerInventoryItem>;
  stopRunning?(id: string): Promise<void>;
  removeStopped(id: string): Promise<void>;
}

/** Every guest container, in any state, that could still reference a conversation workspace. */
export interface AgentWorkspaceContainerReferencePort {
  listWorkspaceReferences(): Promise<AgentWorkspaceContainerReference[]>;
}

export const AGENT_PERSISTENCE_HASH_LABEL = 'com.sulla.persistence-hash';
export const AGENT_PERSISTENCE_KIND_LABEL = 'com.sulla.persistence-kind';

/** Reads only positively-labelled agent containers and inspects them in one Docker batch. */
export class AgentContainerInventory implements AgentContainerInventoryPort, AgentWorkspaceContainerReferencePort {
  constructor(
    private readonly docker: AgentContainerDockerCommandPort,
    private readonly hasher: PersistenceKeyHasher = new PersistenceKeyHasher(),
  ) {}

  /** All containers (not only agent-labelled ones), without the costly --size, so no reference is missed. */
  async listWorkspaceReferences(): Promise<AgentWorkspaceContainerReference[]> {
    let inspected: AgentContainerInventoryItem[];
    try {
      inspected = await this.inspectAllContainers();
    } catch {
      // A container removed between `ps` and `inspect` fails the whole inspect; re-list once.
      inspected = await this.inspectAllContainers();
    }

    return inspected.map(item => ({
      id:              item.id,
      name:            item.name,
      labels:          item.labels,
      mountSources:    item.mountSources ?? [],
      persistenceHash: item.persistenceHash ?? null,
    }));
  }

  private async inspectAllContainers(): Promise<AgentContainerInventoryItem[]> {
    const output = await this.docker.run(['ps', '-aq', '--no-trunc']);
    const ids = output.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (!ids.length) return [];

    return this.parseInspectOutput(await this.docker.run(['inspect', ...ids]));
  }

  async listAgentContainers(): Promise<AgentContainerInventoryItem[]> {
    const output = await this.docker.run([
      'ps', '-a', '--filter', 'label=com.sulla.workload=agent', '--format', '{{.ID}}',
    ]);
    const ids = output.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (!ids.length) return [];

    return this.parseInspectOutput(await this.docker.run(['inspect', '--size', ...ids]));
  }

  async inspect(id: string): Promise<AgentContainerInventoryItem> {
    const [container] = this.parseInspectOutput(await this.docker.run(['inspect', '--size', id]));
    if (!container) throw new Error(`Agent container ${ id } disappeared before re-inspection`);

    return container;
  }

  async removeStopped(id: string): Promise<void> {
    // Deliberately no --force: a container that restarted after inspect must survive.
    await this.docker.run(['rm', '-v', id]);
  }

  async stopRunning(id: string): Promise<void> {
    // A short graceful stop; callers re-inspect and still require the same container run.
    await this.docker.run(['stop', '--time', '5', id]);
  }

  private parseInspectOutput(output: string): AgentContainerInventoryItem[] {
    let inspected: unknown;
    try {
      inspected = JSON.parse(output);
    } catch {
      throw new Error('Docker inspect returned invalid JSON for agent containers');
    }
    if (!Array.isArray(inspected)) throw new Error('Docker inspect returned a non-list for agent containers');

    return inspected.map((raw) => {
      const item = raw as Record<string, any>;
      const state = item.State ?? {};
      const status = typeof state.Status === 'string' ? state.Status : '';
      // Missing State.Running is not evidence of a stopped container.
      const running = state.Running !== false;
      const createdAtMs = AgentContainerInventory.parseTimestamp(item.Created);
      const finishedAt = typeof state.FinishedAt === 'string' ? state.FinishedAt : null;
      const dockerFinishedAt = AgentContainerInventory.parseTimestamp(finishedAt);
      const startedAt = typeof state.StartedAt === 'string' ? state.StartedAt : null;
      const neverStarted = status === 'created' && !running && AgentContainerInventory.isZeroTimestamp(startedAt);
      const finishedAtMs = dockerFinishedAt ?? (neverStarted ? createdAtMs : null);
      const labels = item.Config?.Labels && typeof item.Config.Labels === 'object'
        ? Object.fromEntries(Object.entries(item.Config.Labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        : {};
      const mountSources = Array.isArray(item.Mounts)
        ? item.Mounts
          .map((mount: Record<string, unknown>) => mount?.Source)
          .filter((source: unknown): source is string => typeof source === 'string' && source.startsWith('/'))
        : [];

      return {
        id:          typeof item.Id === 'string' ? item.Id : '',
        name:        typeof item.Name === 'string' ? item.Name.replace(/^\//, '') : '',
        labels,
        running,
        status,
        finishedAtMs,
        createdAtMs,
        startedAt,
        finishedAt,
        sizeRwBytes: Number.isSafeInteger(item.SizeRw) && item.SizeRw >= 0 ? item.SizeRw : null,
        mountSources,
        workingDir: typeof item.Config?.WorkingDir === 'string' ? item.Config.WorkingDir : null,
        persistenceHash: this.persistenceHashOf(labels, mountSources),
      };
    });
  }

  /** Label first (new containers); a /conversations/<hash>/ bind mount for legacy ones. */
  private persistenceHashOf(labels: Record<string, string>, mountSources: string[]): string | null {
    const labelled = labels[AGENT_PERSISTENCE_HASH_LABEL];
    if (this.hasher.isHash(labelled)) return labelled;
    for (const source of mountSources) {
      const hash = this.hasher.hashFromMountSource(source);
      if (hash) return hash;
    }

    return null;
  }

  private static parseTimestamp(value: unknown): number | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    const parsed = Date.parse(value);

    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  private static isZeroTimestamp(value: string | null): boolean {
    if (value === null || value.trim() === '') return true;
    const parsed = Date.parse(value);

    return Number.isFinite(parsed) && parsed <= 0;
  }
}
