// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { issueCapabilityToken } from './auth.js';
/** HTTP client for the legacy Files sync server (config.serverUrl), authenticated with a device capability. */
export class RemoteFilesClient {
    config;
    fetcher;
    constructor(config, fetcher = (input, init) => fetch(input, init)) {
        this.config = config;
        this.fetcher = fetcher;
    }
    headers(extra = {}) { return { authorization: `Bearer ${issueCapabilityToken({ sub: this.config.userId, device_id: this.config.deviceId, scopes: ['files/*'] }, this.config.capabilitySigningKey)}`, ...extra }; }
    async json(path, init = {}) {
        const response = await this.fetcher(new URL(path, this.config.serverUrl), { ...init, headers: { ...this.headers({ 'content-type': 'application/json' }), ...init.headers } });
        if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw Object.assign(new Error(body.error ?? `sync HTTP ${response.status}`), { status: response.status, body });
        }
        return response.status === 204 ? undefined : response.json();
    }
    async putChunk(collectionId, id, bytes) {
        const response = await this.fetcher(new URL(`/v1/chunks/${collectionId}/${id}`, this.config.serverUrl), { method: 'PUT', headers: this.headers({ 'content-type': 'application/octet-stream' }), body: new Uint8Array(bytes) });
        if (!response.ok)
            throw new Error(`chunk upload failed ${response.status}`);
    }
    async getChunk(collectionId, id) {
        const response = await this.fetcher(new URL(`/v1/chunks/${collectionId}/${id}`, this.config.serverUrl), { headers: this.headers() });
        if (!response.ok)
            throw new Error(`chunk download failed ${response.status}`);
        return new Uint8Array(await response.arrayBuffer());
    }
}
