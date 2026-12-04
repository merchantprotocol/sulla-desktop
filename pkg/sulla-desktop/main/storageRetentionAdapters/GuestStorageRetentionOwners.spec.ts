// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { execOptions } from '@pkg/backend/backend';
import type { StorageRetentionRuntime, SullaRuntimeImagePinInventory } from '@pkg/backend/sullaRuntime/StorageRetentionRuntime';

import { SULLA_MANAGED_BUILDKIT_CONTAINER } from './BuildKitCacheRetentionAdapter';
import {
  StorageRetentionAdapterFactory,
  UnavailableBuildKitCacheRetentionOwner,
  UnavailablePackageManagerCacheRetentionOwner,
} from './GuestStorageRetentionOwners';
import type { DockerImageRetentionPins } from './DockerImageRetentionAdapter';
import type { RetentionAdapterContext } from './StorageRetentionAdapterPort';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const IMAGE_ID = 'b'.repeat(64);
const CONTAINER_ID = 'c'.repeat(64);
const REFERENCE = `ghcr.io/merchantprotocol/sulla-agent@sha256:${ 'a'.repeat(64) }`;
const TAG = 'ghcr.io/merchantprotocol/sulla-agent:sha-older';
const LOCAL_ALIAS = 'ghcr.io/merchantprotocol/sulla-agent:local';
const OLD = new Date(NOW - 60 * 24 * 60 * 60 * 1000).toISOString();
const UNIQUE_BYTES = 2_000_000_000;

interface FakeRuntimeOptions {
  pins?: DockerImageRetentionPins;
  containerState?: string;
  registryDigest?: string;
  aliasOnManifestCall?: number;
  pinOnManifestCall?: number;
  invalidContainerInventory?: boolean;
}

class FakeStorageRetentionRuntime implements StorageRetentionRuntime {
  readonly commands: string[][] = [];
  imagePresent = true;
  private pins: DockerImageRetentionPins;
  private readonly containerState?: string;
  private readonly registryDigest: string;
  private readonly aliasOnManifestCall?: number;
  private readonly pinOnManifestCall?: number;
  private readonly invalidContainerInventory: boolean;
  private manifestCalls = 0;
  private aliasAdded = false;

  constructor(options: FakeRuntimeOptions = {}) {
    this.pins = options.pins ?? {
      complete: true,
      references: [],
      managedRepositories: ['ghcr.io/merchantprotocol/sulla-agent'],
      imageIds: [],
    };
    this.containerState = options.containerState;
    this.registryDigest = options.registryDigest ?? REFERENCE.split('@')[1];
    this.aliasOnManifestCall = options.aliasOnManifestCall;
    this.pinOnManifestCall = options.pinOnManifestCall;
    this.invalidContainerInventory = options.invalidContainerInventory ?? false;
  }

  storageRetentionImagePinInventory(): SullaRuntimeImagePinInventory {
    return {
      complete: this.pins.complete,
      references: [...this.pins.references],
      managedRepositories: [...this.pins.managedRepositories],
      imageIds: [...(this.pins.imageIds ?? [])],
      ...(this.pins.blockers ? { blockers: [...this.pins.blockers] } : {}),
    };
  }

  execCommand(...command: string[]): Promise<void>;
  execCommand(options: execOptions, ...command: string[]): Promise<void>;
  execCommand(options: execOptions & { capture: true }, ...command: string[]): Promise<string>;
  async execCommand(optionsOrCommand: execOptions | string, ...command: string[]): Promise<string | void> {
    const options = typeof optionsOrCommand === 'string' ? {} : optionsOrCommand;
    const args = typeof optionsOrCommand === 'string' ? [optionsOrCommand, ...command] : command;
    void options;
    this.commands.push(args);
    if (args[0] !== 'docker') throw new Error('Only the allowlisted Docker client is expected.');
    const dockerArgs = args.slice(1);

    if (dockerArgs[0] === 'image' && dockerArgs[1] === 'ls') return this.imagePresent ? `sha256:${ IMAGE_ID }\n` : '';
    if (dockerArgs[0] === 'container' && dockerArgs[1] === 'ls') return this.invalidContainerInventory ? 'not-a-container-id\n' : this.containerState ? `sha256:${ CONTAINER_ID }\n` : '';
    if (dockerArgs[0] === 'system' && dockerArgs[1] === 'df' && dockerArgs[2] === '--verbose') {
      return this.imagePresent
        ? `Images space usage:\n\nREPOSITORY  TAG  IMAGE ID  CREATED  SIZE  SHARED SIZE  UNIQUE SIZE  CONTAINERS\nghcr.io/merchantprotocol/sulla-agent  sha-older  ${ IMAGE_ID.slice(0, 12) }  60 days ago  2GB  0B  2GB  0\n\nContainers space usage:\n`
        : 'Images space usage:\n\nREPOSITORY  TAG  IMAGE ID  CREATED  SIZE  SHARED SIZE  UNIQUE SIZE  CONTAINERS\n\nContainers space usage:\n';
    }
    if (dockerArgs[0] === 'system' && dockerArgs[1] === 'df') {
      return this.imagePresent
        ? 'TYPE  TOTAL  ACTIVE  SIZE  RECLAIMABLE\nImages  1  0  2GB  2GB (100%)\n'
        : 'TYPE  TOTAL  ACTIVE  SIZE  RECLAIMABLE\nImages  0  0  0B  0B (0%)\n';
    }
    if (dockerArgs[0] === 'image' && dockerArgs[1] === 'inspect') {
      if (!this.imagePresent) throw new Error('No such image');
      return JSON.stringify({
        Id: `sha256:${ IMAGE_ID }`,
        RepoDigests: [REFERENCE],
        RepoTags: this.aliasAdded ? [LOCAL_ALIAS] : ['<none>:<none>'],
        Created: OLD,
      });
    }
    if (dockerArgs[0] === 'container' && dockerArgs[1] === 'inspect') {
      if (!this.containerState) throw new Error('No such container');
      return JSON.stringify({
        Id: `sha256:${ CONTAINER_ID }`,
        Image: `sha256:${ IMAGE_ID }`,
        Config: { Image: TAG },
        State: { Status: this.containerState },
        HostConfig: { LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } } },
      });
    }
    if (dockerArgs[0] === 'manifest' && dockerArgs[1] === 'inspect') {
      this.manifestCalls++;
      if (this.manifestCalls === this.aliasOnManifestCall) this.aliasAdded = true;
      if (this.manifestCalls === this.pinOnManifestCall) {
        this.pins = { ...this.pins, references: [...this.pins.references, REFERENCE] };
      }
      return JSON.stringify({ Ref: REFERENCE, Descriptor: { digest: this.registryDigest } });
    }
    if (dockerArgs[0] === 'image' && dockerArgs[1] === 'rm') {
      if (args.includes('--force') || args.includes('-f')) throw new Error('Force removal is forbidden.');
      this.imagePresent = false;
      return;
    }
    if (dockerArgs[0] === 'info') return 'json-file\n';
    throw new Error(`Unexpected Docker argv: ${ args.join(' ') }`);
  }
}

const context = (): RetentionAdapterContext => ({
  policy: { automatic: true, maxAgeDays: 14, maxBytes: 0 },
  pressureTier: 'normal',
  disk: { status: 'measured', totalBytes: 4_000_000_000, freeBytes: 2_000_000_000, usedPercent: 50 },
  deadlineAt: NOW + 60_000,
  signal: new AbortController().signal,
  maxCandidates: 1,
  cursor: null,
  cleanup: { inventory: async() => ({}) as never },
});

const factory = (runtime: FakeStorageRetentionRuntime) => new StorageRetentionAdapterFactory(runtime, () => NOW, () => 'guest-image-plan');

describe('GuestStorageRetentionOwners', () => {
  // risk: data-loss — a production guest adapter must verify registry provenance and remove only the exact non-force digest.
  it('creates the real Docker adapter over the runtime guest surface and removes only a registry-verified image', async() => {
    const runtime = new FakeStorageRetentionRuntime();
    const adapters = factory(runtime).create();
    const usage = await adapters.dockerImages.inspect(context());
    expect(usage).toMatchObject({ status: 'measured', usedBytes: UNIQUE_BYTES, safelyReclaimableBytes: UNIQUE_BYTES });

    const plan = await adapters.dockerImages.plan(context(), usage);
    expect(plan).toBeDefined();
    const receipt = await adapters.dockerImages.execute(plan!, context());

    expect(receipt).toMatchObject({ status: 'completed', removedBytes: UNIQUE_BYTES });
    expect(runtime.commands).toContainEqual(['docker', 'manifest', 'inspect', '--verbose', REFERENCE]);
    expect(runtime.commands).toContainEqual(['docker', 'image', 'rm', '--no-prune', REFERENCE]);
    expect(runtime.commands.some(command => command.includes('--force') || command.includes('-f'))).toBe(false);
    expect(runtime.commands.some(command => command.includes('system') && command.includes('prune'))).toBe(false);
  });

  // risk: data-loss — running and stopped container references both protect the underlying image ID.
  it.each(['running', 'exited'])('keeps an image referenced by a %s container', async(containerState) => {
    const runtime = new FakeStorageRetentionRuntime({ containerState });
    const adapters = factory(runtime).create();
    const usage = await adapters.dockerImages.inspect(context());

    await expect(adapters.dockerImages.plan(context(), usage)).resolves.toBeUndefined();
    expect(runtime.commands.some(command => command[1] === 'image' && command[2] === 'rm')).toBe(false);
  });

  // risk: data-loss — missing pin inventory and unknown container state cannot authorize cleanup.
  it('blocks if a bundled image-ID pin inventory is incomplete or container state is unknown', async() => {
    const incompletePins = new FakeStorageRetentionRuntime({ pins: {
      complete: false, references: [], managedRepositories: [], imageIds: [], blockers: ['docker-image-bundled-pin-inventory-missing'],
    } });
    const incompleteAdapters = factory(incompletePins).create();
    const incompleteUsage = await incompleteAdapters.dockerImages.inspect(context());
    expect(incompleteUsage.status).toBe('unknown');
    expect(incompleteUsage.blockers).toContain('docker-image-bundled-pin-inventory-missing');
    await expect(incompleteAdapters.dockerImages.plan(context(), incompleteUsage)).resolves.toBeUndefined();

    const unknownState = new FakeStorageRetentionRuntime({ containerState: 'unexpected' });
    const unknownAdapters = factory(unknownState).create();
    const unknownUsage = await unknownAdapters.dockerImages.inspect(context());
    expect(unknownUsage.status).toBe('unknown');
    expect(unknownUsage.blockers).toContain('docker-container-reference-or-state-unknown');
    await expect(unknownAdapters.dockerImages.plan(context(), unknownUsage)).resolves.toBeUndefined();
  });

  // risk: data-loss — a local alias introduced during the registry request must survive and block digest removal.
  it.each([
    { name: 'a local-only image alias', options: { aliasOnManifestCall: 3 }, blockerCode: 'docker-image-alias-added-after-registry-proof' },
    { name: 'a fresh runtime pin', options: { pinOnManifestCall: 3 }, blockerCode: 'docker-image-became-protected-after-registry-proof' },
  ])('rechecks fresh Docker protection after registry proof when $name appears', async({ options, blockerCode }) => {
    const runtime = new FakeStorageRetentionRuntime(options);
    const adapters = factory(runtime).create();
    const usage = await adapters.dockerImages.inspect(context());
    const plan = await adapters.dockerImages.plan(context(), usage);
    expect(plan).toBeDefined();

    const receipt = await adapters.dockerImages.execute(plan!, context());

    expect(receipt).toMatchObject({ status: 'blocked', blockerCodes: [blockerCode] });
    expect(runtime.commands.some(command => command[1] === 'image' && command[2] === 'rm')).toBe(false);
  });

  // risk: image availability — a digest the registry no longer serves must not become an executable plan.
  it('does not plan when the exact immutable digest cannot be re-pulled', async() => {
    const runtime = new FakeStorageRetentionRuntime({ registryDigest: `sha256:${ 'f'.repeat(64) }` });
    const adapters = factory(runtime).create();
    const usage = await adapters.dockerImages.inspect(context());

    await expect(adapters.dockerImages.plan(context(), usage)).resolves.toBeUndefined();
    expect(runtime.commands.some(command => command[1] === 'image' && command[2] === 'rm')).toBe(false);
  });

  // risk: money/data integrity — unavailable cache owners cannot imply safe bytes or invoke any cache deletion.
  it('returns exact unavailable predicates for BuildKit and package caches without guest mutations', async() => {
    const runtime = new FakeStorageRetentionRuntime();
    const adapters = factory(runtime).create();
    const commandsBefore = runtime.commands.length;

    await expect(adapters.buildkitCache.inspect(context())).resolves.toMatchObject({
      status: 'unknown', blockers: [UnavailableBuildKitCacheRetentionOwner.missingPredicate],
    });
    await expect(adapters.packageManagerCache.inspect(context())).resolves.toMatchObject({
      status: 'unknown', blockers: [UnavailablePackageManagerCacheRetentionOwner.missingPredicate],
    });

    const buildKitOwner = new UnavailableBuildKitCacheRetentionOwner(() => NOW);
    await expect(buildKitOwner.pruneManagedBuilder({
      containerName: SULLA_MANAGED_BUILDKIT_CONTAINER,
      expectedContainerId: `sha256:${ 'd'.repeat(64) }`,
      cacheRecordIds: ['record-id'] as const,
      unusedBefore: OLD,
      keepStorageBytes: 0,
      requireIdle: true,
      force: false,
    })).resolves.toMatchObject({
      status: 'blocked', blockerCode: UnavailableBuildKitCacheRetentionOwner.missingPredicate,
    });
    const packageOwner = new UnavailablePackageManagerCacheRetentionOwner(() => NOW);
    await expect(packageOwner.collectSharedCache({
      cacheKey: 'shared-npm', expectedGeneration: 'generation-1', unusedBefore: OLD, targetBytes: 1,
      requireNoProtectedOwners: true, requireNoActiveInstallers: true, managerNativeGc: true, force: false,
    })).resolves.toMatchObject({
      status: 'blocked', blockerCode: UnavailablePackageManagerCacheRetentionOwner.missingPredicate,
    });
    expect(runtime.commands).toHaveLength(commandsBefore);
  });

  // risk: data-loss — log status must never read log payloads or claim bytes from the daemon store.
  it('reports the packaged 10 MiB × 3 rotation default and unknown log bytes from metadata only', async() => {
    const runtime = new FakeStorageRetentionRuntime({ containerState: 'running' });
    const status = await factory(runtime).create().dockerLogStatus.inspect();

    expect(status).toMatchObject({
      status: 'partial', usedBytes: null, activeLoggingDriver: 'json-file',
      packagedDefault: { driver: 'json-file', maxFileBytes: 10 * 1024 * 1024, maxFiles: 3 },
      explicitlyBoundedContainerCount: 1,
      blockers: ['docker-log-usage-not-exposed-without-daemon-store-access'],
    });
    expect(runtime.commands.some(command => command.includes('logs') || command.includes('du') || command.includes('stat'))).toBe(false);

    const incomplete = new FakeStorageRetentionRuntime({ invalidContainerInventory: true });
    await expect(factory(incomplete).create().dockerLogStatus.inspect()).resolves.toMatchObject({
      status: 'unknown', usedBytes: null, observedContainerCount: null,
      blockers: expect.arrayContaining(['docker-container-id-invalid', 'docker-log-usage-not-exposed-without-daemon-store-access']),
    });
  });
});
