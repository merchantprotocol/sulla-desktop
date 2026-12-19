// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Pushes a searchable index of this device's "synced" collections to Sulla
 * Cloud, powering the Cloud web Files screen's My Files list. Only
 * metadata — path, name, mime, size, modified time — ever leaves the
 * device; file bytes stay local until the owner explicitly shares one
 * (see shares.ts's FilesCloudBroker use, which this mirrors).
 *
 * Opt-in is per collection and OFF by default: `cloud_catalog_sync` is a
 * column separate from `home` (which governs device-local sync, not what
 * Sulla Cloud sees). The File Manager's "Show in Sulla Cloud" toggle is
 * the only thing that flips it.
 *
 * Calls go through FilesCloudBroker, the same vault-broker-mediated path
 * shares.ts already uses: this service process has no access to the
 * device's Ed25519 private key (that lives in the Electron main process
 * keystore), so PUT /cloud-files/v1/catalog/:deviceId is authenticated by
 * the signed-in user's bearer token, not a device signature.
 */

import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';

import type pg from 'pg';

import { FilesCloudBroker } from '../cloudBroker.js';
import { isProtectedPath } from '../protectedFiles.js';
import { PgCloudCatalogRepository, type CatalogCollectionRow, type CatalogFileRow } from '../Repositories/CloudCatalogRepository.js';

import type { Config } from '../config.js';

const INTERVAL_MS = 10 * 60_000;
const READY_RETRY_MS = 15_000;
const MAX_ITEMS = 5000;

export interface CatalogSyncStatus {
  lastSyncAt?: string;
  lastError?:  string;
  itemCount?:  number;
}

interface CatalogItem {
  id:          string;
  kind:        'file' | 'folder';
  name:        string;
  path:        string;
  parentPath:  string;
  mime?:       string | null;
  sizeBytes?:  number | null;
  modifiedAt?: string | null;
}

type FileRow = CatalogFileRow;
type CollectionRow = CatalogCollectionRow;

function folderId(collectionId: string, folderPath: string): string {
  return `cff_${ createHash('sha256').update(`${ collectionId }:${ folderPath }`).digest('hex').slice(0, 32) }`;
}

/** Builds file + synthesized-folder catalog items for one collection. Exported for tests. */
/** Collections the owner explicitly showed in Sulla Cloud ($1 = owner user id). Kept for callers; the SQL lives in PgCloudCatalogRepository. */
export const CLOUD_VISIBLE_COLLECTION = PgCloudCatalogRepository.visibleCollection;

export function buildCollectionItems(collection: CollectionRow, files: FileRow[]): CatalogItem[] {
  const items: CatalogItem[] = [];
  const folders = new Map<string, string>(); // folderPath -> parentPath

  const ensureFolder = (folderPath: string, parentPath: string) => {
    if (folders.has(folderPath)) return;
    folders.set(folderPath, parentPath);
  };
  ensureFolder(collection.name, '');

  for (const file of files) {
    const fullPath = `${ collection.name }/${ file.path }`;
    const name = basename(file.path) || file.path;
    const parentDir = dirname(fullPath); // always under collection.name since fullPath is prefixed with it

    // Walk every intermediate directory level so breadcrumb navigation works.
    let cursor = parentDir;
    while (cursor && cursor !== '.' && cursor !== collection.name) {
      const parent = dirname(cursor) === '.' ? collection.name : dirname(cursor);
      ensureFolder(cursor, parent);
      cursor = parent;
    }

    items.push({
      id: `cf_${ file.id }`, kind: 'file', name, path: fullPath, parentPath: parentDir,
      mime: file.mime, sizeBytes: file.size === null ? null : Number(file.size),
      modifiedAt: file.updated_at,
    });
  }

  for (const [folderPath, parentPath] of folders) {
    items.push({
      id: folderId(collection.id, folderPath), kind: 'folder', name: basename(folderPath) || folderPath,
      path: folderPath, parentPath,
    });
  }
  return items;
}

export class CatalogSyncService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly broker?: Pick<FilesCloudBroker, 'execute'>;
  private readonly cloudDeviceId?: string;
  private status: CatalogSyncStatus = {};
  private inFlight: Promise<CatalogSyncStatus> | null = null;
  private lastPushedDigest: string | null = null;
  private generation = 0;

  // Until Files is unlocked, config.userId is still the 'desktop-user' placeholder, so a push would
  // send an empty full snapshot and wipe this device's list in Cloud.
  constructor(
    db: pg.Pool,
    private readonly config: Config,
    private readonly isReady: () => boolean = () => true,
    private readonly catalog: Pick<PgCloudCatalogRepository, 'visibleCollections' | 'visibleFiles'> = new PgCloudCatalogRepository(db),
    broker?: Pick<FilesCloudBroker, 'execute'>,
    cloudDeviceId?: string,
  ) {
    // The Cloud only accepts a push for a device id it registered; config.deviceId is the hostname.
    this.cloudDeviceId = (cloudDeviceId ?? process.env.SULLA_FILES_CLOUD_DEVICE_ID)?.trim() || undefined;
    this.broker = broker ?? (config.mode === 'desktop' && config.vaultBrokerServiceToken && this.cloudDeviceId ? new FilesCloudBroker(config) : undefined);
  }

  start(): void {
    if (this.timer || !this.broker) return;
    this.timer = setInterval(() => { this.syncNow().catch(() => undefined) }, INTERVAL_MS);
    this.timer.unref?.();
    this.firstSyncWhenReady();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.timer = null;
    this.readyTimer = null;
    this.lastPushedDigest = null;
    this.generation += 1;
  }

  private firstSyncWhenReady(): void {
    this.readyTimer = null;
    if (!this.timer) return;
    if (this.isReady()) { this.syncNow().catch(() => undefined); return }
    this.readyTimer = setTimeout(() => this.firstSyncWhenReady(), READY_RETRY_MS);
    this.readyTimer.unref?.();
  }

  getStatus(): CatalogSyncStatus {
    return this.status;
  }

  syncNow(): Promise<CatalogSyncStatus> {
    if (this.inFlight) return this.inFlight;
    const run = this.run().finally(() => { this.inFlight = null });
    this.inFlight = run;
    return run;
  }

  private async run(): Promise<CatalogSyncStatus> {
    if (!this.broker || !this.isReady()) return this.status;
    const runGeneration = this.generation;
    try {
      const collections = await this.catalog.visibleCollections(this.config.userId);

      const items: CatalogItem[] = [];
      for (const collection of collections) {
        if (items.length >= MAX_ITEMS) break;
        const files = await this.catalog.visibleFiles(collection.id, MAX_ITEMS - items.length);
        // Protected files (vaults, wallets, master keys) never reach Cloud, not even by name.
        items.push(...buildCollectionItems(collection, files.filter(file => !isProtectedPath(file.path))));
      }

      const itemsToPush = items.slice(0, MAX_ITEMS);
      const digest = createHash('sha256').update(JSON.stringify(itemsToPush)).digest('hex');
      if (this.lastPushedDigest === digest) {
        this.status = { lastSyncAt: new Date().toISOString(), itemCount: itemsToPush.length };
        return this.status;
      }

      await this.cloud(`/cloud-files/v1/catalog/${ encodeURIComponent(this.cloudDeviceId as string) }`, {
        method: 'PUT',
        body: JSON.stringify({ items: itemsToPush, fullSnapshot: true }),
      });

      if (this.generation === runGeneration) {
        this.lastPushedDigest = digest;
      }
      this.status = { lastSyncAt: new Date().toISOString(), itemCount: itemsToPush.length };
      return this.status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status = { ...this.status, lastError: message };
      return this.status;
    }
  }

  private async cloud(path: string, init: { method: string; body?: string }): Promise<unknown> {
    if (!this.broker) throw Object.assign(new Error('Sulla Cloud broker is unavailable'), { status: 503 });
    const result = await this.broker.execute(path, init.method, init.body, init.body ? 'application/json' : undefined);
    if (result.status < 200 || result.status >= 300) throw Object.assign(new Error(`Sulla Cloud returned ${ result.status }`), { status: 502 });
    return result.body;
  }
}
