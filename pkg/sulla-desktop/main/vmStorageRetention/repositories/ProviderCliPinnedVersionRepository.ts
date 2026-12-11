// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';
import { AgentTaskReopenPolicy } from '@pkg/agent/app/ValueObjects/AgentTaskReopenPolicy';
import type { ProviderCliPinnedVersionSource } from '@pkg/backend/ProviderCliVersionPruner';
import { VERSIONED_PROVIDER_CLI_IDS, type VersionedProviderCliId } from '@pkg/shared/providerCliSelection';

type SnapshotRecord = { snapshot: unknown };

/**
 * Reads the providerCliSnapshot of every task that can still start a container:
 * any task that is not stopped or errored, minus settled (completed/blocked)
 * tasks that already used up their reopens. The typed agent_job_tasks index
 * narrows by status; only the matching task's snapshot is read from the job
 * payload. A query failure propagates, so the pruner deletes nothing.
 */
export class ProviderCliPinnedVersionRepository implements ProviderCliPinnedVersionSource {
  private static readonly VERSION = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

  constructor(
    private readonly connection: Pick<DesktopPostgresConnection, 'select'>,
    private readonly maxReopens = AgentTaskReopenPolicy.MAX_REOPENS,
  ) {}

  async pinnedVersions(): Promise<ReadonlyMap<VersionedProviderCliId, ReadonlySet<string>>> {
    const rows = await this.connection.select<SnapshotRecord>(`SELECT j.tasks -> t.task_index -> 'providerCliSnapshot' AS snapshot
      FROM agent_job_tasks t JOIN agent_jobs j ON j.job_id = t.job_id
      WHERE t.task_status NOT IN ('error', 'stopped')
        AND (j.tasks -> t.task_index -> 'providerCliSnapshot') IS NOT NULL
        AND (t.task_status NOT IN ('completed', 'blocked')
          OR COALESCE(CASE WHEN (j.tasks -> t.task_index ->> 'reopenCount') ~ '^[0-9]{1,9}$'
            THEN (j.tasks -> t.task_index ->> 'reopenCount')::integer END, 0) < $1)`, [this.maxReopens]);
    const pinned = new Map<VersionedProviderCliId, Set<string>>(VERSIONED_PROVIDER_CLI_IDS.map(provider => [provider, new Set<string>()]));
    for (const row of rows) {
      const snapshot = typeof row.snapshot === 'string' ? this.parse(row.snapshot) : row.snapshot;
      if (!snapshot || typeof snapshot !== 'object') continue;
      for (const provider of VERSIONED_PROVIDER_CLI_IDS) {
        const selection = (snapshot as Record<string, unknown>)[provider] as { mode?: unknown; version?: unknown } | undefined;
        if (selection?.mode === 'versioned' && typeof selection.version === 'string' && ProviderCliPinnedVersionRepository.VERSION.test(selection.version)) {
          pinned.get(provider)?.add(selection.version);
        }
      }
    }
    return pinned;
  }

  private parse(text: string): unknown {
    try { return JSON.parse(text) } catch { return undefined }
  }
}
