// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DockerImageRetentionAdapter, DockerImageRetentionOwnerApi } from '@pkg/main/storageRetentionAdapters/DockerImageRetentionAdapter';
import type { RetentionAdapterContext } from '@pkg/main/storageRetentionAdapters/StorageRetentionAdapterPort';

import type { ManagedImageGenerationPolicy, ImageGenerationRemoval } from './ManagedImageGenerationPolicy';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmGuestCommandPort, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

/** Snapshot blockers that only concern size accounting; the generation policy does not need exact sizes. */
const MAX_ADAPTER_PLANS = 5;
const MAX_GENERATION_REMOVALS = 20;

/**
 * Removes old Sulla-managed image generations:
 * 1. generation policy: per managed repository keep the pins plus one previous;
 *    older unpinned images no container uses are untagged ref by ref
 *    (`docker image rm` without --force, so Docker still refuses an in-use image);
 * 2. the existing digest-only adapter (StorageRetentionAdapterFactory.dockerImages)
 *    for untagged, registry-verifiable digest refs.
 * Non-managed images (local builds, moby/buildkit, redis…) are only reported.
 */
export class DockerImageRetentionTask implements VmRetentionTask {
  private static readonly SIZE_ONLY_BLOCKERS: ReadonlySet<string> = new Set([
  'docker-image-total-size-unavailable',
  'docker-image-exclusive-size-inventory-incomplete',
  'docker-image-exclusive-size-unavailable',
]);
  readonly name = 'docker-images';
  readonly weight = 'heavy';

  constructor(
    private readonly owner: DockerImageRetentionOwnerApi,
    private readonly adapter: DockerImageRetentionAdapter,
    private readonly policy: ManagedImageGenerationPolicy,
    private readonly guest: VmGuestCommandPort,
    private readonly now: () => number = Date.now,
  ) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.dockerTaskEnabled('unusedImages'), intervalMs: settings.dockerPruneIntervalMs };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const snapshot = await this.owner.inspect();
    const hardBlockers = (snapshot.blockers ?? []).filter(code => !DockerImageRetentionTask.SIZE_ONLY_BLOCKERS.has(code));
    if (!snapshot.pins.complete || hardBlockers.length) {
      return VmRetentionReceipts.blocked('docker-image-inventory-incomplete', 0, hardBlockers.slice(0, 5));
    }
    const plan = this.policy.plan(snapshot);
    const notes = [...plan.notes, `images-non-managed:${ plan.nonManaged.length }`, ...plan.nonManaged.slice(0, 10).map(ref => `non-managed:${ ref }`)];
    let bytes = 0;
    let removed = 0;
    const removals = plan.removals.slice(0, MAX_GENERATION_REMOVALS);

    if (context.dryRun) {
      bytes += removals.reduce((sum, item) => sum + (item.uniqueBytes ?? 0), 0);
      notes.push(...removals.map(item => `would-remove:${ item.references[0] }`));
    } else if (removals.length) {
      // Re-inspect immediately before removing; act only on images both plans agree on.
      const fresh = await this.owner.inspect();
      const freshHard = (fresh.blockers ?? []).filter(code => !DockerImageRetentionTask.SIZE_ONLY_BLOCKERS.has(code));
      if (!fresh.pins.complete || freshHard.length) return VmRetentionReceipts.blocked('docker-image-inventory-incomplete-before-remove', 0, notes);
      const freshPlan = this.policy.plan(fresh);
      for (const removal of removals) {
        if (!this.policy.stillPlanned(removal, freshPlan)) { notes.push('image-became-protected'); continue }
        const outcome = await this.removeGeneration(removal);
        if (outcome.removed) { removed++; bytes += outcome.bytes } else notes.push(`image-kept:${ outcome.reason }`);
      }
    }
    notes.unshift(`image-generations-${ context.dryRun ? 'planned' : 'removed' }:${ context.dryRun ? removals.length : removed }`);
    // A daemon-side size failure leads, so the one pass log line names it.
    notes.unshift(...(snapshot.notes ?? []));

    const adapterResult = await this.runDigestAdapter(context);
    bytes += adapterResult.bytes;
    notes.push(...adapterResult.notes);
    return VmRetentionReceipts.completed(bytes, notes, context.dryRun);
  }

  private async removeGeneration(removal: ImageGenerationRemoval): Promise<{ removed: boolean; bytes: number; reason?: string }> {
    let refused = 0;
    for (const reference of removal.references) {
      // No --force: Docker refuses to drop the last ref of an image a container uses.
      try { await this.guest.run(['docker', 'image', 'rm', '--no-prune', reference], { timeoutMs: 120_000 }) } catch { refused++ }
    }
    let remaining: string;
    try {
      remaining = await this.guest.run(['docker', 'image', 'ls', '--quiet', '--no-trunc'], { timeoutMs: 60_000 });
    } catch {
      return { removed: false, bytes: 0, reason: 'docker-unavailable-after-remove' };
    }
    // Removing the last tag can delete the image before its digest ref is reached.
    if (remaining.toLowerCase().includes(removal.imageId)) return { removed: false, bytes: 0, reason: refused ? 'docker-refused' : 'image-still-present' };
    return { removed: true, bytes: removal.uniqueBytes ?? 0 };
  }

  /** The adapter sees the pass's real measured tier instead of a hard-coded normal. */
  private adapterTier(context: VmRetentionTaskContext): RetentionAdapterContext['pressureTier'] {
    switch (context.pressure?.tier) {
      case 'tier80': return '80';
      case 'tier90': return '90';
      case 'tier95': return '95';
      default: return 'normal';
    }
  }

  private adapterDisk(context: VmRetentionTaskContext): RetentionAdapterContext['disk'] {
    const pressure = context.pressure;
    if (!pressure || pressure.status !== 'measured') return { status: 'unknown', totalBytes: null, freeBytes: null, usedPercent: null };
    return { status: 'measured', totalBytes: pressure.totalBytes, freeBytes: pressure.freeBytes, usedPercent: pressure.usedPercent };
  }

  private async runDigestAdapter(context: VmRetentionTaskContext): Promise<{ bytes: number; notes: string[] }> {
    const notes: string[] = [];
    let bytes = 0;
    const controller = new AbortController();
    const adapterContext: RetentionAdapterContext = {
      policy:        { automatic: true, maxAgeDays: 1, maxBytes: null },
      pressureTier:  this.adapterTier(context),
      disk:          this.adapterDisk(context),
      deadlineAt:    this.now() + 10 * 60_000,
      signal:        controller.signal,
      maxCandidates: MAX_ADAPTER_PLANS,
      cursor:        null,
      cleanup:       { inventory: async() => undefined },
    };
    try {
      for (let index = 0; index < MAX_ADAPTER_PLANS; index++) {
        const usage = await this.adapter.inspect(adapterContext);
        const plan = await this.adapter.plan(adapterContext, usage);
        if (!plan) break;
        if (context.dryRun) { bytes += plan.estimatedReclaimableBytes; notes.push('digest-ref-would-remove'); break }
        const receipt = await this.adapter.execute(plan, adapterContext);
        if (receipt.status !== 'completed') { notes.push(...receipt.blockerCodes.map(code => `digest-adapter:${ code }`)); break }
        bytes += receipt.removedBytes;
        notes.push('digest-ref-removed');
      }
    } catch {
      notes.push('digest-adapter-failed');
    } finally {
      controller.abort();
    }
    return { bytes, notes };
  }
}
