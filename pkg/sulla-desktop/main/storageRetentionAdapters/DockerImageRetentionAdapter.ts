// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  RetentionAdapterPlanStore,
} from './RetentionAdapterPlanStore';
import {
  RetentionAdapterPolicyGate,
  type RetentionAdapterContext,
  type RetentionAdapterPlan,
  type RetentionAdapterReceipt,
  type RetentionAdapterUsage,
  type StorageRetentionAdapterPort,
} from './StorageRetentionAdapterPort';

export interface DockerImageRetentionImage {
  id: string;
  repoDigests: readonly string[];
  repoTags: readonly string[];
  createdAt: string;
  /** Unique content bytes after excluding shared layers, if the owner API can prove them. */
  uniqueBytes: number | null;
}

export interface DockerImageRetentionContainer {
  imageId: string;
  imageReferences: readonly string[];
  state: 'running' | 'stopped' | 'unknown';
}

export interface DockerImageRetentionPins {
  /** False means the bundle, rollback, or on-demand pin inventory was incomplete. */
  complete: boolean;
  /** Exact refs from bundled-images.yaml/images.lock.json, runtime overrides and rollback pins. */
  references: readonly string[];
  /** Repository keys this Desktop installation actually manages; not a wildcard. */
  managedRepositories: readonly string[];
  /** Config-digest image IDs from the current bundled image lock. */
  imageIds?: readonly string[];
  blockers?: readonly string[];
}

export interface DockerImageRetentionSnapshot {
  complete: boolean;
  observedAt: string;
  usedBytes: number | null;
  images: readonly DockerImageRetentionImage[];
  containers: readonly DockerImageRetentionContainer[];
  pins: DockerImageRetentionPins;
  blockers?: readonly string[];
  /** Non-blocking diagnostics (e.g. why size accounting was unavailable). */
  notes?: readonly string[];
}

/** Domain API only. Implementations must use Docker image/container APIs, never store files or force removal. */
export interface DockerImageRetentionOwnerApi {
  inspect(): Promise<DockerImageRetentionSnapshot>;
  verifyRegistryDigest(reference: string): Promise<boolean>;
  removeImageByDigest(reference: string, options: { force: false }): Promise<{ removedBytes: number }>;
}

export class DockerImageRetentionBlockedError extends Error {
  constructor(readonly blockerCode: string) {
    super(blockerCode);
    this.name = 'DockerImageRetentionBlockedError';
  }
}

interface DockerImageCandidate {
  imageId: string;
  reference: string;
  repository: string;
  createdAt: string;
  maxAgeDays: number;
  maxBytes: number | null;
  estimatedBytes: number;
}

const MAX_REGISTRY_PROBES_PER_PLAN = 10;
const DIGEST_REF = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\/[a-z0-9][a-z0-9._/-]*)@(sha256:[a-f0-9]{64})$/i;
const IMAGE_ID = /^(?:sha256:)?[a-f0-9]{64}$/i;

/** Deletes only aged, unpinned, unused, registry-verifiable digest references. */
export class DockerImageRetentionAdapter implements StorageRetentionAdapterPort {
  readonly category = 'docker-images' as const;
  readonly adapterId = 'docker-images-retention';
  readonly operation = 'docker-verified-image-tags' as const;

  private readonly planStore: RetentionAdapterPlanStore<DockerImageCandidate>;

  constructor(
    private readonly owner: DockerImageRetentionOwnerApi,
    private readonly policy = new RetentionAdapterPolicyGate(),
    now: () => number = Date.now,
    newPlanId?: () => string,
  ) {
    this.planStore = new RetentionAdapterPlanStore(this.adapterId, this.category, this.operation, now, newPlanId);
  }

  async inspect(context: RetentionAdapterContext): Promise<RetentionAdapterUsage> {
    const observedAt = new Date().toISOString();
    if (context.signal.aborted) return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['cancelled'] }, observedAt);
    try {
      const snapshot = await this.owner.inspect();
      if (!this.isComplete(snapshot)) {
        const inventoryObservedAt = Number.isFinite(Date.parse(snapshot.observedAt)) ? snapshot.observedAt : observedAt;
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: this.snapshotBlockers(snapshot) }, inventoryObservedAt);
      }
      if (snapshot.usedBytes === null) {
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['docker-image-total-size-unavailable'] }, snapshot.observedAt);
      }
      const usedBytes = snapshot.usedBytes;
      const candidates = this.candidates(snapshot, context);
      const lowerBoundBytes = candidates.reduce((sum, candidate) => sum + candidate.estimatedBytes, 0);
      return this.policy.usage({
        status: 'measured',
        usedBytes,
        safelyReclaimableBytes: Math.min(usedBytes, lowerBoundBytes),
        protectedBytes: Math.max(0, usedBytes - lowerBoundBytes),
        blockers: this.snapshotBlockers(snapshot),
      }, snapshot.observedAt);
    } catch {
      return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['docker-image-owner-unavailable'] }, observedAt);
    }
  }

  async plan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): Promise<RetentionAdapterPlan | undefined> {
    if (!this.policy.mayPlan(context, usage)) return undefined;
    try {
      const snapshot = await this.owner.inspect();
      if (!this.isComplete(snapshot)) return undefined;
      for (const candidate of this.candidates(snapshot, context).slice(0, MAX_REGISTRY_PROBES_PER_PLAN)) {
        if (this.policy.executionState(context)) return undefined;
        if (await this.owner.verifyRegistryDigest(candidate.reference)) {
          return this.planStore.create(candidate, candidate.estimatedBytes);
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  async execute(plan: RetentionAdapterPlan, context: RetentionAdapterContext): Promise<RetentionAdapterReceipt> {
    const stop = this.policy.executionState(context);
    if (stop) return this.policy.receipt(stop, [stop]);
    const stored = this.planStore.resolve(plan);
    if (!stored) return this.policy.receipt('blocked', ['plan-not-owned']);
    if (stored.expired) {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('expired', ['plan-expired']);
    }
    if (!context.policy.automatic || context.policy.maxAgeDays !== stored.candidate.maxAgeDays
      || context.policy.maxBytes !== stored.candidate.maxBytes
      || !this.policy.oldEnough(stored.candidate.createdAt, context.policy.maxAgeDays)) {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('blocked', ['policy-no-longer-allows-image']);
    }

    try {
      const snapshot = await this.owner.inspect();
      if (!this.isComplete(snapshot)) return this.policy.receipt('blocked', ['docker-image-inventory-incomplete'], { skippedCount: 1 });
      const candidate = this.candidates(snapshot, context).find(item => item.imageId === stored.candidate.imageId
        && item.reference === stored.candidate.reference && item.createdAt === stored.candidate.createdAt);
      if (!candidate) return this.policy.receipt('blocked', ['image-became-protected'], { skippedCount: 1 });
      if (this.policy.executionState(context)) {
        const state = this.policy.executionState(context)!;
        return this.policy.receipt(state, [state], { skippedCount: 1 });
      }
      if (!await this.owner.verifyRegistryDigest(candidate.reference)) {
        return this.policy.receipt('blocked', ['registry-digest-not-repullable'], { skippedCount: 1 });
      }
      const finalState = this.policy.executionState(context);
      if (finalState) return this.policy.receipt(finalState, [finalState], { skippedCount: 1 });

      // Docker refuses this non-force removal if a container acquired the image
      // after our inventory check; no daemon-owned store files are touched.
      const removed = await this.owner.removeImageByDigest(candidate.reference, { force: false });
      this.planStore.delete(plan.planId);
      if (!Number.isSafeInteger(removed.removedBytes) || removed.removedBytes < 0) {
        return this.policy.receipt('partial', ['docker-image-reclaimed-size-unknown']);
      }
      return this.policy.receipt('completed', [], { removedBytes: removed.removedBytes });
    } catch (error) {
      this.planStore.delete(plan.planId);
      if (error instanceof DockerImageRetentionBlockedError) {
        return this.policy.receipt('blocked', [error.blockerCode], { skippedCount: 1 });
      }
      return this.policy.receipt('partial', ['docker-image-removal-failed'], { skippedCount: 1 });
    }
  }

  private isComplete(snapshot: DockerImageRetentionSnapshot): boolean {
    return snapshot.complete && snapshot.pins.complete && Number.isFinite(Date.parse(snapshot.observedAt)) && snapshot.usedBytes !== null
      && Number.isSafeInteger(snapshot.usedBytes) && snapshot.usedBytes >= 0
      && snapshot.images.every(image => IMAGE_ID.test(image.id))
      && snapshot.containers.every(container => container.state !== 'unknown' && IMAGE_ID.test(container.imageId));
  }

  private candidates(snapshot: DockerImageRetentionSnapshot, context: RetentionAdapterContext): DockerImageCandidate[] {
    if (!this.isComplete(snapshot) || context.policy.maxAgeDays === null
      || context.policy.maxBytes !== null && snapshot.usedBytes! <= context.policy.maxBytes) return [];
    const candidates: DockerImageCandidate[] = [];
    for (const image of snapshot.images) {
      if (!this.policy.oldEnough(image.createdAt, context.policy.maxAgeDays)) continue;
      // Image size includes shared layers. Unknown/zero exclusive bytes are
      // not a sound reason to remove an image automatically.
      if (!Number.isFinite(Date.parse(image.createdAt)) || image.uniqueBytes === null
        || !Number.isSafeInteger(image.uniqueBytes) || image.uniqueBytes <= 0) continue;
      if (image.repoDigests.length !== 1) continue;
      // Only a digest-only local image is reclaimable by the exact digest owner.
      if (image.repoTags.some(tag => tag.trim() && tag.trim() !== '<none>:<none>')) continue;
      const reference = this.exactRegistryDigest(image.repoDigests[0]);
      if (!reference) continue;
      const parsed = DIGEST_REF.exec(reference);
      if (!parsed) continue;
      const repository = parsed[1].toLowerCase();
      if (!snapshot.pins.managedRepositories.some(value => value.toLowerCase() === repository)) continue;
      if (this.isLocalOnly(reference, image.repoTags)) continue;
      if (this.isPinned(image.id, reference, image.repoTags, snapshot.pins)) continue;
      if (this.usedByContainer(image, reference, snapshot.containers)) continue;
      candidates.push({
        imageId: image.id.toLowerCase().replace(/^sha256:/, ''),
        reference,
        repository,
        createdAt: image.createdAt,
        maxAgeDays: context.policy.maxAgeDays,
        maxBytes: context.policy.maxBytes,
        estimatedBytes: image.uniqueBytes,
      });
    }
    return candidates.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  private exactRegistryDigest(value: string): string | undefined {
    const reference = value.trim().toLowerCase();
    const parsed = DIGEST_REF.exec(reference);
    if (!parsed || this.isLocalRegistry(parsed[1].split('/')[0])) return undefined;
    return reference;
  }

  private isLocalRegistry(authority: string): boolean {
    return /^(?:localhost|127(?:\.\d{1,3}){3})(?::\d{1,5})?$/.test(authority)
      || /^\[::1\](?::\d{1,5})?$/.test(authority)
      || authority.endsWith('.localhost');
  }

  private isLocalOnly(reference: string, tags: readonly string[]): boolean {
    const localRepository = /(?:^|\/)avl-local(?::|$)/i.test(reference);
    const localTag = tags.some(tag => /:(?:local(?:-[^/]*)?|broken(?:-[^/]*)?)$/i.test(tag.trim()));
    return localRepository || localTag;
  }

  private isPinned(imageId: string, reference: string, tags: readonly string[], pins: DockerImageRetentionPins): boolean {
    const refs = new Set([reference.toLowerCase(), ...tags.map(tag => tag.toLowerCase())]);
    const normalizedId = imageId.toLowerCase().replace(/^sha256:/, '');
    return pins.references.some(pin => refs.has(pin.trim().toLowerCase()))
      || (pins.imageIds ?? []).some(pin => pin.toLowerCase().replace(/^sha256:/, '') === normalizedId);
  }

  private snapshotBlockers(snapshot: DockerImageRetentionSnapshot): string[] {
    const blockers = [...(snapshot.blockers ?? [])];
    if (!blockers.length && !this.isComplete(snapshot)) blockers.push('docker-image-inventory-incomplete');
    return [...new Set(blockers)];
  }

  private usedByContainer(image: DockerImageRetentionImage, reference: string, containers: readonly DockerImageRetentionContainer[]): boolean {
    const imageId = image.id.toLowerCase().replace(/^sha256:/, '');
    const tags = new Set([...image.repoTags, reference].map(value => value.trim().toLowerCase()));
    return containers.some(container => container.state === 'unknown'
      || container.imageId.toLowerCase().replace(/^sha256:/, '') === imageId
      || container.imageReferences.some(value => tags.has(value.trim().toLowerCase())));
  }
}
