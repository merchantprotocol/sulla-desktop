// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  BuildKitCacheRetentionAdapter,
  type BuildKitCachePruneRequest,
  type BuildKitCachePruneResult,
  type BuildKitCacheRetentionOwnerApi,
  type BuildKitCacheSnapshot,
} from './BuildKitCacheRetentionAdapter';
import {
  DockerImageRetentionAdapter,
  DockerImageRetentionBlockedError,
  type DockerImageRetentionContainer,
  type DockerImageRetentionImage,
  type DockerImageRetentionOwnerApi,
  type DockerImageRetentionPins,
  type DockerImageRetentionSnapshot,
} from './DockerImageRetentionAdapter';
import type { StorageRetentionRuntime } from '@pkg/backend/sullaRuntime/StorageRetentionRuntime';

import {
  PackageManagerCacheRetentionAdapter,
  type PackageManagerCacheGcRequest,
  type PackageManagerCacheGcResult,
  type PackageManagerCacheRetentionOwnerApi,
  type PackageManagerCacheSnapshot,
} from './PackageManagerCacheRetentionAdapter';

const IMAGE_ID = /^(?:sha256:)?[a-f0-9]{64}$/i;
const DOCKER_IMAGE_ID = /^(?:sha256:)?[a-f0-9]{12,64}$/i;
const REGISTRY_DIGEST = /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\/[a-z0-9][a-z0-9._/-]*)@(sha256:[a-f0-9]{64})$/i;
const MANAGED_REPOSITORY = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?\/[a-z0-9][a-z0-9._/-]*$/i;
const DEFAULT_DOCKER_LOG_SIZE_BYTES = 10 * 1024 * 1024;
const DEFAULT_DOCKER_LOG_FILE_COUNT = 3;

/** Narrow subset implemented by SullaRuntimeBackend; the owner controls every Docker argv. */
export interface StorageRetentionGuestCommandRunner {
  execCommand(options: { capture: true; root: true }, ...command: string[]): Promise<string>;
  execCommand(options: { root: true }, ...command: string[]): Promise<void>;
}

export interface DockerImageRetentionPinSource {
  read(): DockerImageRetentionPins;
}

export interface DockerLogUsageStatus {
  /** Docker exposes log configuration, not aggregate log bytes; usage stays unknown without store access. */
  status: 'partial' | 'unknown';
  usedBytes: null;
  activeLoggingDriver: string | null;
  packagedDefault: { driver: 'json-file'; maxFileBytes: number; maxFiles: number };
  observedContainerCount: number | null;
  explicitlyBoundedContainerCount: number | null;
  explicitlyOtherContainerCount: number | null;
  containerLogConfigUnknownCount: number | null;
  blockers: string[];
}

export interface StorageRetentionAdapters {
  dockerImages: DockerImageRetentionAdapter;
  buildkitCache: BuildKitCacheRetentionAdapter;
  packageManagerCache: PackageManagerCacheRetentionAdapter;
  dockerLogStatus: { inspect(): Promise<DockerLogUsageStatus> };
}

interface DockerContainerInspection {
  Id?: unknown;
  Image?: unknown;
  Config?: { Image?: unknown };
  State?: { Status?: unknown };
  HostConfig?: { LogConfig?: { Type?: unknown; Config?: unknown } };
}

class DockerDiskUsageParser {
  parseImageStoreBytes(output: string): number | undefined {
    for (const line of output.split(/\r?\n/)) {
      const columns = line.trim().split(/\s{2,}/);
      if (columns[0] === 'Images' && columns.length >= 4) return this.parseBytes(columns[3]);
    }
    return undefined;
  }

  parseUniqueImageBytes(output: string): { complete: boolean; bytesByImageId: Map<string, number> } {
    const bytesByImageId = new Map<string, number>();
    const lines = output.split(/\r?\n/);
    let inImagesSection = false;
    let headerSeen = false;
    let complete = true;

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^Images space usage:?$/i.test(trimmed)) {
        inImagesSection = true;
        continue;
      }
      if (inImagesSection && /^(?:Containers|Local Volumes|Volumes|Build Cache) space usage:?$/i.test(trimmed)) break;
      if (!inImagesSection || !trimmed) continue;
      const columns = trimmed.split(/\s{2,}/);
      if (!headerSeen) {
        if (columns.includes('REPOSITORY') && columns.includes('IMAGE ID') && columns.includes('UNIQUE SIZE')) headerSeen = true;
        continue;
      }

      if (columns.length < 8 || !DOCKER_IMAGE_ID.test(columns[2])) {
        complete = false;
        continue;
      }
      const bytes = this.parseBytes(columns[6]);
      if (bytes === undefined) {
        complete = false;
        continue;
      }
      const imageId = this.normalizeImageId(columns[2]);
      const existing = bytesByImageId.get(imageId);
      if (existing !== undefined && existing !== bytes) {
        bytesByImageId.delete(imageId);
        complete = false;
      } else {
        bytesByImageId.set(imageId, bytes);
      }
    }
    return { complete: headerSeen && complete, bytesByImageId };
  }

  uniqueBytesForImage(imageId: string, bytesByImageId: Map<string, number>): number | null {
    const normalized = this.normalizeImageId(imageId);
    const matches = [...bytesByImageId.entries()].filter(([id]) => id.startsWith(normalized) || normalized.startsWith(id));
    return matches.length === 1 ? matches[0][1] : null;
  }

  parseBytes(value: string): number | undefined {
    const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB|PB|KiB|MiB|GiB|TiB|PiB)?$/i.exec(value.trim());
    if (!match) return undefined;
    const unit = (match[2] ?? 'B').toUpperCase();
    const binary = unit.endsWith('IB');
    const exponent = unit === 'B' ? 0
      : unit.startsWith('K') ? 1
        : unit.startsWith('M') ? 2
          : unit.startsWith('G') ? 3
            : unit.startsWith('T') ? 4 : 5;
    const factor = (binary ? 1024 : 1000) ** exponent;
    const bytes = Math.round(Number(match[1]) * factor);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
  }

  normalizeImageId(imageId: string): string {
    return imageId.toLowerCase().replace(/^sha256:/, '');
  }
}

/** Read-only Docker guest owner. It uses Docker's client APIs only, never daemon storage paths. */
export class GuestDockerImageRetentionOwner implements DockerImageRetentionOwnerApi {
  private readonly diskUsage = new DockerDiskUsageParser();

  constructor(
    private readonly guest: StorageRetentionGuestCommandRunner,
    private readonly pinSource: DockerImageRetentionPinSource,
    private readonly now: () => number = Date.now,
  ) {}

  async inspect(): Promise<DockerImageRetentionSnapshot> {
    const observedAt = new Date(this.now()).toISOString();
    const blockers: string[] = [];
    const pins = this.readPins(blockers);

    try {
      const [imageIdsOutput, containerIdsOutput, summaryOutput, verboseOutput] = await Promise.all([
        this.capture(['image', 'ls', '--no-trunc', '--quiet']),
        this.capture(['container', 'ls', '--all', '--quiet', '--no-trunc']),
        this.capture(['system', 'df']),
        this.capture(['system', 'df', '--verbose']),
      ]);
      const imageIds = this.ids(imageIdsOutput, 'docker-image-id-invalid', blockers);
      const containerIds = this.ids(containerIdsOutput, 'docker-container-id-invalid', blockers);
      const usedBytes = this.diskUsage.parseImageStoreBytes(summaryOutput);
      if (usedBytes === undefined) blockers.push('docker-image-total-size-unavailable');
      const uniqueInventory = this.diskUsage.parseUniqueImageBytes(verboseOutput);
      if (!uniqueInventory.complete) blockers.push('docker-image-exclusive-size-inventory-incomplete');

      const images: DockerImageRetentionImage[] = [];
      let imagesComplete = true;
      for (const imageId of imageIds) {
        try {
          const raw = await this.capture(['image', 'inspect', '--format', '{{json .}}', imageId]);
          const value = this.jsonObject(raw) as { Id?: unknown; RepoDigests?: unknown; RepoTags?: unknown; Created?: unknown };
          const id = typeof value.Id === 'string' ? value.Id : imageId;
          const repoDigests = this.stringArray(value.RepoDigests);
          const repoTags = this.stringArray(value.RepoTags);
          const createdAt = typeof value.Created === 'string' ? value.Created : '';
          if (!IMAGE_ID.test(id) || !Number.isFinite(Date.parse(createdAt)) || !repoDigests || !repoTags) {
            imagesComplete = false;
            blockers.push('docker-image-inspect-incomplete');
            continue;
          }
          const uniqueBytes = this.diskUsage.uniqueBytesForImage(id, uniqueInventory.bytesByImageId);
          if (uniqueBytes === null) blockers.push('docker-image-exclusive-size-unavailable');
          images.push({ id, repoDigests, repoTags, createdAt, uniqueBytes });
        } catch {
          imagesComplete = false;
          blockers.push('docker-image-inspect-incomplete');
        }
      }

      const containerInventory = await this.inspectContainers(containerIds, blockers);
      const complete = !blockers.some(code => [
        'docker-image-id-invalid', 'docker-container-id-invalid', 'docker-image-total-size-unavailable',
        'docker-image-exclusive-size-inventory-incomplete', 'docker-image-inspect-incomplete',
        'docker-container-inventory-incomplete',
      ].includes(code)) && imagesComplete && containerInventory.complete;
      return {
        complete,
        observedAt,
        usedBytes: usedBytes ?? null,
        images,
        containers: containerInventory.containers,
        pins,
        blockers: [...new Set(blockers)],
      };
    } catch {
      return {
        complete: false,
        observedAt,
        usedBytes: null,
        images: [],
        containers: [],
        pins,
        blockers: [...new Set([...blockers, 'docker-image-owner-api-unavailable'])],
      };
    }
  }

  async verifyRegistryDigest(reference: string): Promise<boolean> {
    const parsed = REGISTRY_DIGEST.exec(reference.trim().toLowerCase());
    if (!parsed || this.isLocalRegistry(parsed[1])) return false;
    const pins = this.readPins([]);
    if (!pins.complete || !pins.managedRepositories.some(repository => repository.toLowerCase() === parsed[1].toLowerCase())) return false;

    try {
      const output = await this.capture(['manifest', 'inspect', '--verbose', reference]);
      const descriptor = this.jsonObject(output).Descriptor as { digest?: unknown } | undefined;
      const digest = typeof descriptor?.digest === 'string' ? descriptor.digest.toLowerCase() : '';
      return digest === parsed[2].toLowerCase();
    } catch {
      return false;
    }
  }

  async removeImageByDigest(reference: string, options: { force: false }): Promise<{ removedBytes: number }> {
    if (options.force !== false) throw new DockerImageRetentionBlockedError('docker-image-force-removal-not-supported');
    const normalizedReference = reference.trim().toLowerCase();

    // Capture the canonical image ID before the registry request. Nothing is
    // removed unless a second complete inventory still maps this exact digest
    // to the same ID after the network round trip.
    const initialSnapshot = await this.inspect();
    if (!initialSnapshot.complete || !initialSnapshot.pins.complete) {
      throw new DockerImageRetentionBlockedError('docker-image-inventory-incomplete');
    }
    const initialImage = initialSnapshot.images.find(candidate => candidate.repoDigests.length === 1
      && candidate.repoDigests[0].toLowerCase() === normalizedReference);
    if (!initialImage || initialImage.uniqueBytes === null || initialImage.uniqueBytes <= 0) {
      throw new DockerImageRetentionBlockedError('docker-image-exact-digest-or-exclusive-size-unavailable');
    }
    if (this.hasAliases(initialImage) || this.imageIsProtected(initialImage, normalizedReference, initialSnapshot)) {
      throw new DockerImageRetentionBlockedError('docker-image-alias-or-protection-present');
    }
    if (!await this.verifyRegistryDigest(normalizedReference)) {
      throw new DockerImageRetentionBlockedError('registry-digest-not-repullable');
    }

    // The remote proof can take time. Refresh all pins, containers, tags and
    // image identity after it, immediately before removing only the digest ref.
    const finalSnapshot = await this.inspect();
    if (!finalSnapshot.complete || !finalSnapshot.pins.complete) {
      throw new DockerImageRetentionBlockedError('docker-image-inventory-incomplete-after-registry-proof');
    }
    const finalImage = finalSnapshot.images.find(candidate => candidate.repoDigests.length === 1
      && candidate.repoDigests[0].toLowerCase() === normalizedReference);
    if (!finalImage || this.diskUsage.normalizeImageId(finalImage.id) !== this.diskUsage.normalizeImageId(initialImage.id)) {
      throw new DockerImageRetentionBlockedError('docker-image-identity-changed-after-registry-proof');
    }
    if (this.hasAliases(finalImage)) {
      throw new DockerImageRetentionBlockedError('docker-image-alias-added-after-registry-proof');
    }
    if (this.imageIsProtected(finalImage, normalizedReference, finalSnapshot)) {
      throw new DockerImageRetentionBlockedError('docker-image-became-protected-after-registry-proof');
    }
    if (finalImage.uniqueBytes === null || finalImage.uniqueBytes <= 0) {
      throw new DockerImageRetentionBlockedError('docker-image-exclusive-size-unavailable-after-registry-proof');
    }

    // Never remove by image ID (which can erase tags); target this verified digest only.
    await this.guest.execCommand({ root: true }, 'docker', 'image', 'rm', '--no-prune', normalizedReference);
    const remainingIdsOutput = await this.capture(['image', 'ls', '--no-trunc', '--quiet']);
    const remainingIds = this.ids(remainingIdsOutput, 'docker-image-id-invalid', undefined);
    const stillPresent = remainingIds.some(id => this.diskUsage.normalizeImageId(id) === this.diskUsage.normalizeImageId(finalImage.id));
    return { removedBytes: stillPresent ? 0 : finalImage.uniqueBytes };
  }

  async inspectDockerLogUsage(): Promise<DockerLogUsageStatus> {
    const packagedDefault = {
      driver: 'json-file' as const,
      maxFileBytes: DEFAULT_DOCKER_LOG_SIZE_BYTES,
      maxFiles: DEFAULT_DOCKER_LOG_FILE_COUNT,
    };
    try {
      const activeLoggingDriver = (await this.capture(['info', '--format', '{{.LoggingDriver}}'])).trim() || null;
      const inventoryBlockers: string[] = [];
      const ids = this.ids(await this.capture(['container', 'ls', '--all', '--quiet', '--no-trunc']), 'docker-container-id-invalid', inventoryBlockers);
      const inspections = await this.readContainerInspections(ids);
      if (inventoryBlockers.length || !inspections.complete || !activeLoggingDriver) {
        const blockers = [...inventoryBlockers];
        if (!inspections.complete) blockers.push('docker-log-configuration-inventory-incomplete');
        if (!activeLoggingDriver) blockers.push('docker-log-driver-unavailable');
        blockers.push('docker-log-usage-not-exposed-without-daemon-store-access');
        return {
          status: 'unknown', usedBytes: null, activeLoggingDriver, packagedDefault,
          observedContainerCount: null, explicitlyBoundedContainerCount: null,
          explicitlyOtherContainerCount: null, containerLogConfigUnknownCount: null,
          blockers: [...new Set(blockers)],
        };
      }
      let explicitlyBoundedContainerCount = 0;
      let explicitlyOtherContainerCount = 0;
      let containerLogConfigUnknownCount = 0;
      for (const inspection of inspections.items) {
        const logConfig = inspection.HostConfig?.LogConfig;
        const values = logConfig?.Config;
        if (logConfig?.Type === 'json-file' && values && typeof values === 'object'
          && (values as Record<string, unknown>)['max-size'] === '10m'
          && (values as Record<string, unknown>)['max-file'] === '3') {
          explicitlyBoundedContainerCount++;
        } else if (!logConfig?.Type || logConfig.Type === 'json-file' && (!values || typeof values !== 'object')) {
          containerLogConfigUnknownCount++;
        } else {
          explicitlyOtherContainerCount++;
        }
      }
      const blockers = ['docker-log-usage-not-exposed-without-daemon-store-access'];
      if (activeLoggingDriver !== packagedDefault.driver) blockers.push('docker-log-active-driver-differs-from-packaged-default');
      if (containerLogConfigUnknownCount > 0) blockers.push('docker-log-effective-container-options-not-reported');
      return {
        status: 'partial', usedBytes: null, activeLoggingDriver, packagedDefault,
        observedContainerCount: inspections.items.length,
        explicitlyBoundedContainerCount,
        explicitlyOtherContainerCount,
        containerLogConfigUnknownCount,
        blockers,
      };
    } catch {
      return {
        status: 'unknown', usedBytes: null, activeLoggingDriver: null, packagedDefault,
        observedContainerCount: null, explicitlyBoundedContainerCount: null,
        explicitlyOtherContainerCount: null, containerLogConfigUnknownCount: null,
        blockers: ['docker-log-configuration-inventory-incomplete', 'docker-log-usage-not-exposed-without-daemon-store-access'],
      };
    }
  }

  private async inspectContainers(ids: readonly string[], blockers: string[]): Promise<{ complete: boolean; containers: DockerImageRetentionContainer[] }> {
    const inspected = await this.readContainerInspections(ids);
    const containers: DockerImageRetentionContainer[] = [];
    if (!inspected.complete) blockers.push('docker-container-inventory-incomplete');
    for (const value of inspected.items) {
      const id = typeof value.Id === 'string' ? value.Id : '';
      const imageId = typeof value.Image === 'string' ? value.Image : '';
      const imageReference = typeof value.Config?.Image === 'string' ? value.Config.Image.trim() : '';
      const state = this.containerState(value.State?.Status);
      if (!IMAGE_ID.test(id) || !IMAGE_ID.test(imageId) || !imageReference || state === 'unknown') {
        blockers.push('docker-container-reference-or-state-unknown');
        containers.push({ imageId: imageId || id, imageReferences: imageReference ? [imageReference] : [], state: 'unknown' });
        continue;
      }
      containers.push({ imageId, imageReferences: [imageReference], state });
    }
    return { complete: inspected.complete && !blockers.includes('docker-container-reference-or-state-unknown'), containers };
  }

  private async readContainerInspections(ids: readonly string[]): Promise<{ complete: boolean; items: DockerContainerInspection[] }> {
    const items: DockerContainerInspection[] = [];
    let complete = true;
    for (const id of ids) {
      try {
        const value = this.jsonObject(await this.capture(['container', 'inspect', '--format', '{{json .}}', id])) as DockerContainerInspection;
        if (typeof value.Id !== 'string' || !IMAGE_ID.test(value.Id)
          || typeof value.Image !== 'string' || !IMAGE_ID.test(value.Image)
          || typeof value.Config?.Image !== 'string' || !value.Config.Image.trim()) complete = false;
        items.push(value);
      } catch {
        complete = false;
      }
    }
    return { complete, items };
  }

  private readPins(blockers: string[]): DockerImageRetentionPins {
    try {
      const value = this.pinSource.read();
      const references = Array.isArray(value.references) && value.references.every(item => typeof item === 'string' && item.trim().length > 0)
        ? [...value.references] : [];
      const managedRepositories = Array.isArray(value.managedRepositories)
        && value.managedRepositories.every(item => typeof item === 'string' && MANAGED_REPOSITORY.test(item))
        ? [...value.managedRepositories] : [];
      const imageIds = value.imageIds === undefined ? []
        : Array.isArray(value.imageIds) && value.imageIds.every(item => typeof item === 'string' && IMAGE_ID.test(item)) ? [...value.imageIds] : [];
      const valid = value.complete
        && Array.isArray(value.references) && value.references.every(item => typeof item === 'string' && item.trim().length > 0)
        && Array.isArray(value.managedRepositories) && value.managedRepositories.every(item => typeof item === 'string' && MANAGED_REPOSITORY.test(item))
        && (value.imageIds === undefined || Array.isArray(value.imageIds) && value.imageIds.every(item => typeof item === 'string' && IMAGE_ID.test(item)))
        && (value.blockers === undefined || Array.isArray(value.blockers) && value.blockers.every(item => typeof item === 'string'));
      const reasons = [...(value.blockers ?? [])];
      if (!valid && reasons.length === 0) reasons.push('docker-image-pin-inventory-incomplete');
      blockers.push(...reasons);
      return { complete: valid, references, managedRepositories, imageIds, blockers: [...new Set(reasons)] };
    } catch {
      const reasons = ['docker-image-pin-inventory-unavailable'];
      blockers.push(...reasons);
      return { complete: false, references: [], managedRepositories: [], imageIds: [], blockers: reasons };
    }
  }

  private hasAliases(image: DockerImageRetentionImage): boolean {
    return image.repoTags.some(tag => tag.trim() && tag.trim() !== '<none>:<none>');
  }

  private imageIsProtected(image: DockerImageRetentionImage, reference: string, snapshot: DockerImageRetentionSnapshot): boolean {
    const normalizedId = this.diskUsage.normalizeImageId(image.id);
    const references = new Set([reference, ...image.repoDigests, ...image.repoTags].map(value => value.trim().toLowerCase()));
    const pinnedRefs = snapshot.pins.references.map(value => value.trim().toLowerCase());
    const pinnedIds = (snapshot.pins.imageIds ?? []).map(value => this.diskUsage.normalizeImageId(value));
    return pinnedRefs.some(pin => references.has(pin)) || pinnedIds.includes(normalizedId)
      || snapshot.containers.some(container => container.state === 'unknown'
        || this.diskUsage.normalizeImageId(container.imageId) === normalizedId
        || container.imageReferences.some(value => references.has(value.trim().toLowerCase())));
  }

  private async capture(args: string[]): Promise<string> {
    return this.guest.execCommand({ capture: true, root: true }, 'docker', ...args);
  }

  private ids(output: string, blocker: string, blockers: string[] | undefined): string[] {
    const values = output.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    if (values.some(value => !IMAGE_ID.test(value))) {
      if (!blockers) throw new Error(blocker);
      blockers.push(blocker);
    }
    return [...new Set(values.filter(value => IMAGE_ID.test(value)))];
  }

  private stringArray(value: unknown): string[] | undefined {
    if (value === null) return [];
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) return undefined;
    return value;
  }

  private jsonObject(value: string): Record<string, any> {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected one Docker JSON object.');
    return parsed;
  }

  private containerState(value: unknown): DockerImageRetentionContainer['state'] {
    if (value === 'running' || value === 'paused' || value === 'restarting' || value === 'created' || value === 'removing') return 'running';
    if (value === 'exited' || value === 'dead') return 'stopped';
    return 'unknown';
  }

  private isLocalRegistry(authority: string): boolean {
    return /^(?:localhost|127(?:\.\d{1,3}){3})(?::\d{1,5})?$/.test(authority)
      || /^\[::1\](?::\d{1,5})?$/.test(authority) || authority.endsWith('.localhost');
  }
}

/** No current guest owner proves builder identity, active-build count, or exact safe GC. */
export class UnavailableBuildKitCacheRetentionOwner implements BuildKitCacheRetentionOwnerApi {
  static readonly missingPredicate = 'buildkit-managed-builder-identity-and-active-build-inventory-unavailable';

  constructor(private readonly now: () => number = Date.now) {}

  async inspectManagedBuilder(): Promise<BuildKitCacheSnapshot> {
    return {
      complete: false,
      observedAt: new Date(this.now()).toISOString(),
      blockers: [UnavailableBuildKitCacheRetentionOwner.missingPredicate],
    };
  }

  async pruneManagedBuilder(_request: BuildKitCachePruneRequest): Promise<BuildKitCachePruneResult> {
    return { status: 'blocked', removedBytes: 0, skippedCount: 1, blockerCode: UnavailableBuildKitCacheRetentionOwner.missingPredicate };
  }
}

/** No fixed shared cache keys, installer/job owner inventory, or native GC surface exists in this backend. */
export class UnavailablePackageManagerCacheRetentionOwner implements PackageManagerCacheRetentionOwnerApi {
  static readonly missingPredicate = 'shared-package-cache-location-and-active-installer-or-job-owner-inventory-unavailable';

  constructor(private readonly now: () => number = Date.now) {}

  async inspectSharedCaches(): Promise<PackageManagerCacheSnapshot> {
    return {
      complete: false,
      observedAt: new Date(this.now()).toISOString(),
      caches: [],
      blockers: [UnavailablePackageManagerCacheRetentionOwner.missingPredicate],
    };
  }

  async collectSharedCache(_request: PackageManagerCacheGcRequest): Promise<PackageManagerCacheGcResult> {
    return {
      status: 'blocked', removedBytes: 0, skippedCount: 1,
      blockerCode: UnavailablePackageManagerCacheRetentionOwner.missingPredicate,
    };
  }
}

/** Creates concrete adapters without starting a scheduler or touching Docker/cache state. */
export class StorageRetentionAdapterFactory {
  constructor(
    private readonly runtime: StorageRetentionRuntime,
    private readonly now: () => number = Date.now,
    private readonly newPlanId?: () => string,
  ) {}

  create(): StorageRetentionAdapters {
    const pinSource: DockerImageRetentionPinSource = { read: () => this.runtime.storageRetentionImagePinInventory() };
    const dockerOwner = new GuestDockerImageRetentionOwner(this.runtime, pinSource, this.now);
    return {
      dockerImages: new DockerImageRetentionAdapter(dockerOwner, undefined, this.now, this.newPlanId),
      buildkitCache: new BuildKitCacheRetentionAdapter(new UnavailableBuildKitCacheRetentionOwner(this.now), undefined, this.now, this.newPlanId),
      packageManagerCache: new PackageManagerCacheRetentionAdapter(new UnavailablePackageManagerCacheRetentionOwner(this.now), undefined, this.now, this.newPlanId),
      dockerLogStatus: { inspect: () => dockerOwner.inspectDockerLogUsage() },
    };
  }
}
