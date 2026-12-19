// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Fulfills the web Files screen's two device-only actions — preview/download
 * a file's bytes, or mint a public link — without the browser ever holding
 * a device signature. Polls `GET /cloud-files/v1/catalog/:deviceId/desktop-
 * requests` through the same vault-broker path catalogSync.ts uses, then
 * fulfills each request through code the local File Manager UI already
 * exercises: streamFileContent (permission/size-checked local read) for
 * content, SharesService.create (the exact path a local "Copy link" click
 * takes, including its own call back to Cloud's POST /shares) for links.
 *
 * Catalog ids for files are `cf_<local file id>` (see catalogSync.ts's
 * buildCollectionItems), so the local file is recovered by stripping that
 * prefix — no extra id-mapping storage needed.
 */

import { FilesCloudBroker } from '../cloudBroker.js';
import { streamFileContent } from '../fileStream.js';
import { assertUnprotectedFile } from '../protectedFiles.js';
import { PgCloudCatalogRepository } from '../Repositories/CloudCatalogRepository.js';

import type { Config } from '../config.js';
import type { SharesService } from '../shares.js';
import type { Store } from '../store.js';
import type pg from 'pg';

// Poll every 30s while idle; shift to 4s active burst for 2 minutes after seeing work.
export const IDLE_POLL_INTERVAL_MS = 30_000;
export const ACTIVE_POLL_INTERVAL_MS = 4_000;
export const ACTIVE_BURST_WINDOW_MS = 120_000;
const MAX_REQUESTS_PER_TICK = 20;
export const CONTENT_REQUEST_MAX_BYTES = 5 * 1024 * 1024;

interface PendingRequest { id: string; kind: 'content' | 'link'; catalogId: string; accessMode?: 'view' | 'download' | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function localFileId(catalogId: string): string | null {
  const id = typeof catalogId === 'string' && catalogId.startsWith('cf_') ? catalogId.slice(3) : '';
  return UUID.test(id) ? id : null;
}

/** Only these messages reach Cloud; anything else (it may name local paths) is replaced. */
class RequestRefused extends Error {}

export class DesktopRequestSyncService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly broker?: Pick<FilesCloudBroker, 'execute'>;
  private readonly cloudDeviceId?: string;
  private ticking = false;
  private stopped = true;
  private activeUntil = 0;
  private generation = 0;

  constructor(
    private readonly db: pg.Pool,
    private readonly config: Config,
    private readonly store: Store,
    private readonly shares: SharesService,
    private readonly catalog: Pick<PgCloudCatalogRepository, 'visibleFile'> = new PgCloudCatalogRepository(db),
    broker?: Pick<FilesCloudBroker, 'execute'>,
    cloudDeviceId?: string,
  ) {
    this.cloudDeviceId = (cloudDeviceId ?? process.env.SULLA_FILES_CLOUD_DEVICE_ID)?.trim() || undefined;
    this.broker = broker ?? (config.mode === 'desktop' && config.vaultBrokerServiceToken && this.cloudDeviceId ? new FilesCloudBroker(config) : undefined);
  }

  start(): void {
    if (!this.stopped || !this.broker) return;
    this.stopped = false;
    this.activeUntil = 0;
    this.generation += 1;
    void this.tick().catch(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    this.activeUntil = 0;
    this.generation += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      void this.tick().catch(() => undefined);
    }, delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.broker || this.ticking || this.stopped) return;
    this.ticking = true;
    const runGeneration = this.generation;
    try {
      const result = await this.cloud(`/cloud-files/v1/catalog/${ encodeURIComponent(this.cloudDeviceId as string) }/desktop-requests`, 'GET');
      if (this.stopped || this.generation !== runGeneration) return;
      const requests = result && typeof result === 'object' && Array.isArray((result as { requests?: unknown }).requests)
        ? (result as { requests: PendingRequest[] }).requests : [];
      if (requests.length > 0) {
        this.activeUntil = Date.now() + ACTIVE_BURST_WINDOW_MS;
      }
      for (const request of requests.slice(0, MAX_REQUESTS_PER_TICK)) {
        if (this.stopped || this.generation !== runGeneration) break;
        try {
          if (request.kind === 'content') await this.fulfillContent(request);
          else await this.fulfillLink(request);
        } catch (error) {
          await this.fail(request.id, error);
        }
      }
    } catch {
      // Signed out or offline — the next tick retries; nothing to report locally.
    } finally {
      this.ticking = false;
      if (!this.stopped && !this.timer) {
        const nextDelay = this.generation !== runGeneration ? 0 : (Date.now() < this.activeUntil ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS);
        this.scheduleNext(nextDelay);
      }
    }
  }

  /** Same boundary as the catalog push: an unprotected file in a collection the owner showed in Cloud. */
  private async eligibleFile(catalogId: string): Promise<string> {
    const fileId = localFileId(catalogId);
    if (!fileId) throw new RequestRefused('that catalog entry is not a file');
    const file = await this.catalog.visibleFile(this.config.userId, fileId);
    if (!file) throw new RequestRefused('file not found or no longer shown in Sulla Cloud');
    await assertUnprotectedFile(this.db, file).catch(() => { throw new RequestRefused('this file is protected and stays on the Desktop') });
    return fileId;
  }

  private async fulfillContent(request: PendingRequest): Promise<void> {
    const fileId = await this.eligibleFile(request.catalogId);
    const content = await streamFileContent(this.db, this.config, this.store, fileId, undefined, undefined, new AbortController().signal);
    if (!content) throw new RequestRefused('this file has no readable version');
    if (content.size > CONTENT_REQUEST_MAX_BYTES) throw new RequestRefused('this file exceeds the 5MB preview limit');
    const chunks: Buffer[] = [];
    for await (const part of content.body) chunks.push(part);
    await this.cloud(
      `/cloud-files/v1/catalog/${ encodeURIComponent(this.cloudDeviceId as string) }/desktop-requests/${ encodeURIComponent(request.id) }/content`,
      'PUT', new Uint8Array(Buffer.concat(chunks)), content.mime || 'application/octet-stream',
    );
  }

  private async fulfillLink(request: PendingRequest): Promise<void> {
    const fileId = await this.eligibleFile(request.catalogId);
    const created = await this.shares.create(
      { user: this.config.userId, device: this.config.deviceId },
      // Cloud only attaches, and the relay only serves, a link stamped with this Desktop's Cloud device id.
      { fileId, accessMode: request.accessMode === 'download' ? 'download' : 'view', deviceId: this.cloudDeviceId },
    );
    const linkId = (created as { id?: string }).id;
    if (!linkId) throw new RequestRefused('Sulla Cloud did not confirm the new link');
    await this.cloud(
      `/cloud-files/v1/catalog/${ encodeURIComponent(this.cloudDeviceId as string) }/desktop-requests/${ encodeURIComponent(request.id) }/link`,
      'POST', JSON.stringify({ linkId }), 'application/json',
    );
  }

  private async fail(requestId: string, error: unknown): Promise<void> {
    const message = error instanceof RequestRefused ? error.message : 'Your Desktop could not fulfill this request.';
    try {
      await this.cloud(
        `/cloud-files/v1/catalog/${ encodeURIComponent(this.cloudDeviceId as string) }/desktop-requests/${ encodeURIComponent(requestId) }/fail`,
        'POST', JSON.stringify({ error: message }), 'application/json',
      );
    } catch { /* best effort — the request expires on the Cloud side on its own */ }
  }

  private async cloud(path: string, method: string, body?: string | Uint8Array, contentType?: string): Promise<unknown> {
    if (!this.broker) throw Object.assign(new Error('Sulla Cloud broker is unavailable'), { status: 503 });
    const result = await this.broker.execute(path, method, body, contentType);
    if (result.status < 200 || result.status >= 300) throw Object.assign(new Error(`Sulla Cloud returned ${ result.status }`), { status: 502 });
    return result.body;
  }
}
