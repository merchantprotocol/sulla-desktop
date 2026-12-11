// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  DockerImageRetentionImage,
  DockerImageRetentionSnapshot,
} from '@pkg/main/storageRetentionAdapters/DockerImageRetentionAdapter';

export interface ImageGenerationRemoval {
  imageId: string;
  repository: string;
  /** Every tag and digest ref the image carries, tags first. */
  references: string[];
  createdAt: string;
  uniqueBytes: number | null;
}

export interface ImageGenerationPlan {
  removals: ImageGenerationRemoval[];
  /** Refs in repositories Sulla does not manage (local builds, buildkit, redis…). Reported, never touched. */
  nonManaged: string[];
  notes: string[];
}

/** Port so the policy does not import backend code directly. */
export interface ImageRepositoryKeyResolver {
  repositoryOf(reference: string): string | undefined;
}

const LOCAL_ONLY = /(?:^|[:/-])local(?:-[^/:]*)?$|:broken(?:-[^/]*)?$/i;

/**
 * Per managed repository: keep every pinned image, every image any container
 * (any state) uses, anything newer than the newest pin, and exactly one
 * previous generation older than the newest pin. Older unpinned, unused
 * generations are removal candidates. Repositories with no pinned image
 * present are left alone (no proof of which one is current).
 */
export class ManagedImageGenerationPolicy {
  constructor(private readonly repositories: ImageRepositoryKeyResolver) {}

  plan(snapshot: DockerImageRetentionSnapshot): ImageGenerationPlan {
    const managed = new Set(snapshot.pins.managedRepositories.map(value => value.toLowerCase()));
    const groups = new Map<string, DockerImageRetentionImage[]>();
    const nonManaged: string[] = [];
    const notes: string[] = [];

    for (const image of snapshot.images) {
      const references = this.references(image);
      if (!references.length) { notes.push('image-untagged-left-for-digest-adapter'); continue }
      const repositories = new Set(references.map(reference => this.repositories.repositoryOf(reference)?.toLowerCase() ?? '?'));
      if (repositories.size !== 1 || repositories.has('?')) { notes.push('image-multi-repository-kept'); continue }
      const repository = [...repositories][0];
      if (!managed.has(repository) || references.some(reference => LOCAL_ONLY.test(reference))) {
        nonManaged.push(image.repoTags.find(tag => tag && tag !== '<none>:<none>') ?? references[0]);
        continue;
      }
      groups.set(repository, [...(groups.get(repository) ?? []), image]);
    }

    const removals: ImageGenerationRemoval[] = [];
    for (const [repository, images] of groups) {
      const sorted = [...images].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const pinned = sorted.filter(image => this.isPinned(image, snapshot));
      if (!pinned.length) { notes.push(`repo-without-local-pin:${ repository }`); continue }
      const newestPin = Math.max(...pinned.map(image => Date.parse(image.createdAt)));
      let previousKept = false;
      for (const image of sorted) {
        const created = Date.parse(image.createdAt);
        if (this.isPinned(image, snapshot)) continue;
        if (!Number.isFinite(created) || created > newestPin) continue;
        if (!previousKept) { previousKept = true; continue }
        if (this.isUsed(image, snapshot)) continue;
        removals.push({
          imageId: this.normalizeId(image.id),
          repository,
          references: this.references(image),
          createdAt: image.createdAt,
          uniqueBytes: image.uniqueBytes,
        });
      }
    }
    return { removals, nonManaged: [...new Set(nonManaged)].sort(), notes: [...new Set(notes)] };
  }

  /** A removal is still valid only if a fresh snapshot plans the same image with the same refs. */
  stillPlanned(removal: ImageGenerationRemoval, fresh: ImageGenerationPlan): boolean {
    const match = fresh.removals.find(candidate => candidate.imageId === removal.imageId);
    return !!match && match.references.join('\n') === removal.references.join('\n');
  }

  private references(image: DockerImageRetentionImage): string[] {
    const tags = image.repoTags.map(tag => tag.trim()).filter(tag => tag && tag !== '<none>:<none>');
    const digests = image.repoDigests.map(digest => digest.trim()).filter(Boolean);
    return [...tags, ...digests];
  }

  private isPinned(image: DockerImageRetentionImage, snapshot: DockerImageRetentionSnapshot): boolean {
    const references = new Set(this.references(image).map(value => value.toLowerCase()));
    const id = this.normalizeId(image.id);
    return snapshot.pins.references.some(pin => references.has(pin.trim().toLowerCase()))
      || (snapshot.pins.imageIds ?? []).some(pin => this.normalizeId(pin) === id);
  }

  private isUsed(image: DockerImageRetentionImage, snapshot: DockerImageRetentionSnapshot): boolean {
    const id = this.normalizeId(image.id);
    const references = new Set(this.references(image).map(value => value.toLowerCase()));
    return snapshot.containers.some(container => container.state === 'unknown'
      || this.normalizeId(container.imageId) === id
      || container.imageReferences.some(value => references.has(value.trim().toLowerCase())));
  }

  private normalizeId(value: string): string {
    return value.toLowerCase().replace(/^sha256:/, '');
  }
}
