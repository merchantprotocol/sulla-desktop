// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { GuestDirectoryJanitor } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

export const LEGACY_RUNTIME_DOCS_ROOT = '/mnt/data/sulla/runtime/docs';
const ENTRY_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,200}$/;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;

/** Retires the legacy per-thread docs copies nothing reads any more; only entries older than 7 days. */
export class LegacyRuntimeDocsRetireTask implements VmRetentionTask {
  readonly name = 'legacy-runtime-docs';
  readonly weight = 'light';

  constructor(
    private readonly janitor: GuestDirectoryJanitor,
    private readonly now: () => number = Date.now,
    private readonly root = LEGACY_RUNTIME_DOCS_ROOT,
  ) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const entries = await this.janitor.list(this.root);
    if (!entries) return VmRetentionReceipts.skipped('docs-root-absent');
    const cutoff = this.now() - MAX_AGE_MS;
    const invalid = entries.filter(entry => !ENTRY_NAME.test(entry.name) || entry.name === '..').length;
    const symlinks = entries.filter(entry => entry.type === 'l').length;
    const names = entries
      .filter(entry => ENTRY_NAME.test(entry.name) && entry.name !== '..' && entry.type !== 'l' && entry.mtimeMs < cutoff)
      .map(entry => entry.name);
    const outcomes = names.length ? await this.janitor.delete(this.root, names, context.dryRun) : [];
    const summary = GuestDirectoryJanitor.summarize(outcomes);
    return VmRetentionReceipts.completed(summary.bytes, [
      `docs-entries:${ entries.length }`,
      ...GuestDirectoryJanitor.notes('docs', outcomes),
      ...(invalid ? [`docs-invalid-name:${ invalid }`] : []),
      ...(symlinks ? [`docs-symlink-ignored:${ symlinks }`] : []),
    ], context.dryRun);
  }
}
