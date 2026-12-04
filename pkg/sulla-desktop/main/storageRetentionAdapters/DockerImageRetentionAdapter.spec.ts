// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import {
  DockerImageRetentionAdapter,
  type DockerImageRetentionContainer,
  type DockerImageRetentionImage,
  type DockerImageRetentionOwnerApi,
  type DockerImageRetentionSnapshot,
} from './DockerImageRetentionAdapter';
import type { RetentionAdapterContext } from './StorageRetentionAdapterPort';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const OLD = new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString();
const DIGEST = `ghcr.io/merchantprotocol/sulla-agent@sha256:${ 'a'.repeat(64) }`;
const TAG = 'ghcr.io/merchantprotocol/sulla-agent:sha-older';
const IMAGE_ID = 'b'.repeat(64);

const image = (overrides: Partial<DockerImageRetentionImage> = {}): DockerImageRetentionImage => ({
  id: IMAGE_ID,
  repoDigests: [DIGEST],
  repoTags: ['<none>:<none>'],
  createdAt: OLD,
  uniqueBytes: 128,
  ...overrides,
});

const container = (overrides: Partial<DockerImageRetentionContainer> = {}): DockerImageRetentionContainer => ({
  imageId: IMAGE_ID,
  imageReferences: [TAG],
  state: 'running',
  ...overrides,
});

const snapshot = (overrides: Partial<DockerImageRetentionSnapshot> = {}): DockerImageRetentionSnapshot => ({
  complete: true,
  observedAt: new Date(NOW).toISOString(),
  usedBytes: 1000,
  images: [image()],
  containers: [],
  pins: { complete: true, references: [], managedRepositories: ['ghcr.io/merchantprotocol/sulla-agent'] },
  ...overrides,
});

const context = (overrides: Partial<RetentionAdapterContext['policy']> = {}): RetentionAdapterContext => ({
  policy: { automatic: true, maxAgeDays: 14, maxBytes: 100, ...overrides },
  pressureTier: 'normal',
  disk: { status: 'measured', totalBytes: 2000, freeBytes: 1000, usedPercent: 50 },
  deadlineAt: NOW + 60_000,
  signal: new AbortController().signal,
  maxCandidates: 1,
  cursor: null,
  cleanup: { inventory: async() => ({}) as never },
});

class FakeDockerImageOwner implements DockerImageRetentionOwnerApi {
  current: DockerImageRetentionSnapshot;
  readonly inspect = vi.fn(async() => this.current);
  readonly verifyRegistryDigest = vi.fn(async(reference: string) => reference === DIGEST);
  readonly removeImageByDigest = vi.fn(async() => ({ removedBytes: 128 }));

  constructor(initial: DockerImageRetentionSnapshot) {
    this.current = initial;
  }
}

const adapter = (owner: DockerImageRetentionOwnerApi) => new DockerImageRetentionAdapter(owner, undefined, () => NOW, () => 'image-plan');

describe('DockerImageRetentionAdapter', () => {
  // risk: data-loss — an eligible-looking digest must remain protected if a
  // running/stopped container or any deployment/rollback pin references it.
  it('plans only a re-pullable managed digest that no container or pin references', async() => {
    const pinned = image({ id: 'c'.repeat(64), repoDigests: [`ghcr.io/merchantprotocol/sulla-agent@sha256:${ 'c'.repeat(64) }`], repoTags: ['ghcr.io/merchantprotocol/sulla-agent:rollback'] });
    const local = image({ id: 'd'.repeat(64), repoDigests: [`ghcr.io/merchantprotocol/sulla-agent@sha256:${ 'd'.repeat(64) }`], repoTags: ['ghcr.io/merchantprotocol/sulla-agent:local-debug'] });
    const ambiguous = image({ id: 'e'.repeat(64), repoDigests: [DIGEST, `ghcr.io/merchantprotocol/sulla-agent@sha256:${ 'e'.repeat(64) }`] });
    const running = image({ id: 'f'.repeat(64), repoDigests: [`ghcr.io/merchantprotocol/sulla-agent@sha256:${ 'f'.repeat(64) }`], repoTags: ['ghcr.io/merchantprotocol/sulla-agent:running'] });
    const stopped = image({ id: '1'.repeat(64), repoDigests: [`ghcr.io/merchantprotocol/sulla-agent@sha256:${ '1'.repeat(64) }`], repoTags: ['ghcr.io/merchantprotocol/sulla-agent:stopped'] });
    const owner = new FakeDockerImageOwner(snapshot({
      images: [image(), pinned, local, ambiguous, running, stopped],
      containers: [
        container({ imageId: running.id, imageReferences: running.repoTags, state: 'running' }),
        container({ imageId: stopped.id, imageReferences: stopped.repoTags, state: 'stopped' }),
      ],
      pins: {
        complete: true,
        references: ['ghcr.io/merchantprotocol/sulla-agent:rollback'],
        managedRepositories: ['ghcr.io/merchantprotocol/sulla-agent'],
      },
    }));
    const cleanup = adapter(owner);

    const usage = await cleanup.inspect(context());
    expect(usage).toMatchObject({ status: 'measured', safelyReclaimableBytes: 128, usedBytes: 1000 });
    const plan = await cleanup.plan(context(), usage);
    expect(plan?.estimatedReclaimableBytes).toBe(128);
    expect(owner.verifyRegistryDigest).toHaveBeenCalledTimes(1);
    expect(owner.verifyRegistryDigest).toHaveBeenCalledWith(DIGEST);
  });

  // risk: image availability — remove only the exact digest after a fresh
  // provenance check and let Docker refuse any new container reference.
  it('removes a verified digest by reference with force disabled', async() => {
    const owner = new FakeDockerImageOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);

    await expect(cleanup.execute(plan!, context())).resolves.toMatchObject({ status: 'completed', removedBytes: 128 });
    expect(owner.verifyRegistryDigest).toHaveBeenCalledTimes(2);
    expect(owner.removeImageByDigest).toHaveBeenCalledWith(DIGEST, { force: false });
  });

  // risk: data-loss — a container may acquire an image after preview; the
  // execution-time inventory must win, and removal must never be forced.
  it('rechecks container references immediately before non-force removal', async() => {
    const owner = new FakeDockerImageOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);
    expect(plan).toBeDefined();

    owner.current = snapshot({ containers: [container({ state: 'stopped' })] });
    const receipt = await cleanup.execute(plan!, context());

    expect(receipt).toMatchObject({ status: 'blocked', skippedCount: 1 });
    expect(owner.removeImageByDigest).not.toHaveBeenCalled();
  });

  // risk: image availability — changing the age/size policy after preview
  // must not keep an obsolete removal authorization alive.
  it('invalidates an image plan when the configured size ceiling changes', async() => {
    const owner = new FakeDockerImageOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);

    await expect(cleanup.execute(plan!, context({ maxBytes: 1500 }))).resolves.toMatchObject({ status: 'blocked', blockerCodes: ['policy-no-longer-allows-image'] });
    expect(owner.removeImageByDigest).not.toHaveBeenCalled();
  });

  // risk: image availability — incomplete protection data or an unverified
  // registry digest must fail closed instead of removing a local-only image.
  it('fails closed when pin inventory or registry provenance is incomplete', async() => {
    const incomplete = new FakeDockerImageOwner(snapshot({ pins: { complete: false, references: [], managedRepositories: [] } }));
    const incompleteUsage = await adapter(incomplete).inspect(context());
    expect(incompleteUsage).toMatchObject({ status: 'unknown', safelyReclaimableBytes: null });
    await expect(adapter(incomplete).plan(context(), incompleteUsage)).resolves.toBeUndefined();

    const unverified = new FakeDockerImageOwner(snapshot());
    unverified.verifyRegistryDigest.mockResolvedValue(false);
    const cleanup = adapter(unverified);
    const usage = await cleanup.inspect(context());
    await expect(cleanup.plan(context(), usage)).resolves.toBeUndefined();
    expect(unverified.removeImageByDigest).not.toHaveBeenCalled();
  });

  // risk: data-loss — immutable bundled image IDs remain protected even when a tag changes.
  it('protects a config-digest image ID recorded in the bundled pin inventory', async() => {
    const owner = new FakeDockerImageOwner(snapshot({ pins: {
      complete: true, references: [], managedRepositories: ['ghcr.io/merchantprotocol/sulla-agent'], imageIds: [IMAGE_ID],
    } }));
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());

    await expect(cleanup.plan(context(), usage)).resolves.toBeUndefined();
    expect(owner.removeImageByDigest).not.toHaveBeenCalled();
  });

  // risk: image availability — an image size without proven exclusive layers
  // is not a safe estimate of reclaimable space.
  it('does not plan images with unknown or zero unique layer bytes', async() => {
    const owner = new FakeDockerImageOwner(snapshot({ images: [image({ uniqueBytes: null })] }));
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    expect(usage.safelyReclaimableBytes).toBe(0);
    await expect(cleanup.plan(context(), usage)).resolves.toBeUndefined();
  });
});
