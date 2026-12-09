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
// Someone is waiting on their phone or in a browser for this answer.
const POLL_INTERVAL_MS = 4_000;
const MAX_REQUESTS_PER_TICK = 20;
export const CONTENT_REQUEST_MAX_BYTES = 5 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function localFileId(catalogId) {
    const id = typeof catalogId === 'string' && catalogId.startsWith('cf_') ? catalogId.slice(3) : '';
    return UUID.test(id) ? id : null;
}
/** Only these messages reach Cloud; anything else (it may name local paths) is replaced. */
class RequestRefused extends Error {
}
export class DesktopRequestSyncService {
    db;
    config;
    store;
    shares;
    catalog;
    timer = null;
    broker;
    cloudDeviceId;
    ticking = false;
    constructor(db, config, store, shares, catalog = new PgCloudCatalogRepository(db)) {
        this.db = db;
        this.config = config;
        this.store = store;
        this.shares = shares;
        this.catalog = catalog;
        this.cloudDeviceId = process.env.SULLA_FILES_CLOUD_DEVICE_ID?.trim() || undefined;
        this.broker = config.mode === 'desktop' && config.vaultBrokerServiceToken && this.cloudDeviceId ? new FilesCloudBroker(config) : undefined;
    }
    start() {
        if (this.timer || !this.broker)
            return;
        this.timer = setInterval(() => { this.tick().catch(() => undefined); }, POLL_INTERVAL_MS);
        this.timer.unref?.();
        this.tick().catch(() => undefined);
    }
    stop() {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = null;
    }
    async tick() {
        if (!this.broker || this.ticking)
            return;
        this.ticking = true;
        try {
            const result = await this.cloud(`/cloud-files/v1/catalog/${encodeURIComponent(this.cloudDeviceId)}/desktop-requests`, 'GET');
            const requests = result && typeof result === 'object' && Array.isArray(result.requests)
                ? result.requests : [];
            for (const request of requests.slice(0, MAX_REQUESTS_PER_TICK)) {
                try {
                    if (request.kind === 'content')
                        await this.fulfillContent(request);
                    else
                        await this.fulfillLink(request);
                }
                catch (error) {
                    await this.fail(request.id, error);
                }
            }
        }
        catch {
            // Signed out or offline — the next tick retries; nothing to report locally.
        }
        finally {
            this.ticking = false;
        }
    }
    /** Same boundary as the catalog push: an unprotected file in a collection the owner showed in Cloud. */
    async eligibleFile(catalogId) {
        const fileId = localFileId(catalogId);
        if (!fileId)
            throw new RequestRefused('that catalog entry is not a file');
        const file = await this.catalog.visibleFile(this.config.userId, fileId);
        if (!file)
            throw new RequestRefused('file not found or no longer shown in Sulla Cloud');
        await assertUnprotectedFile(this.db, file).catch(() => { throw new RequestRefused('this file is protected and stays on the Desktop'); });
        return fileId;
    }
    async fulfillContent(request) {
        const fileId = await this.eligibleFile(request.catalogId);
        const content = await streamFileContent(this.db, this.config, this.store, fileId, undefined, undefined, new AbortController().signal);
        if (!content)
            throw new RequestRefused('this file has no readable version');
        if (content.size > CONTENT_REQUEST_MAX_BYTES)
            throw new RequestRefused('this file exceeds the 5MB preview limit');
        const chunks = [];
        for await (const part of content.body)
            chunks.push(part);
        await this.cloud(`/cloud-files/v1/catalog/${encodeURIComponent(this.cloudDeviceId)}/desktop-requests/${encodeURIComponent(request.id)}/content`, 'PUT', new Uint8Array(Buffer.concat(chunks)), content.mime || 'application/octet-stream');
    }
    async fulfillLink(request) {
        const fileId = await this.eligibleFile(request.catalogId);
        const created = await this.shares.create({ user: this.config.userId, device: this.config.deviceId }, 
        // Cloud only attaches, and the relay only serves, a link stamped with this Desktop's Cloud device id.
        { fileId, accessMode: request.accessMode === 'download' ? 'download' : 'view', deviceId: this.cloudDeviceId });
        const linkId = created.id;
        if (!linkId)
            throw new RequestRefused('Sulla Cloud did not confirm the new link');
        await this.cloud(`/cloud-files/v1/catalog/${encodeURIComponent(this.cloudDeviceId)}/desktop-requests/${encodeURIComponent(request.id)}/link`, 'POST', JSON.stringify({ linkId }), 'application/json');
    }
    async fail(requestId, error) {
        const message = error instanceof RequestRefused ? error.message : 'Your Desktop could not fulfill this request.';
        try {
            await this.cloud(`/cloud-files/v1/catalog/${encodeURIComponent(this.cloudDeviceId)}/desktop-requests/${encodeURIComponent(requestId)}/fail`, 'POST', JSON.stringify({ error: message }), 'application/json');
        }
        catch { /* best effort — the request expires on the Cloud side on its own */ }
    }
    async cloud(path, method, body, contentType) {
        if (!this.broker)
            throw Object.assign(new Error('Sulla Cloud broker is unavailable'), { status: 503 });
        const result = await this.broker.execute(path, method, body, contentType);
        if (result.status < 200 || result.status >= 300)
            throw Object.assign(new Error(`Sulla Cloud returned ${result.status}`), { status: 502 });
        return result.body;
    }
}
