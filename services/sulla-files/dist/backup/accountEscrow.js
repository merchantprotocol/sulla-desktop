// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash, hkdfSync } from 'node:crypto';
import { decryptWithKey, encryptWithKey } from '@sulla/vault-crypto';
/** Adapter for Desktop's authenticated Sulla Cloud channel; auth stays in the caller/broker. */
export class CloudAccountEscrowClient {
    cloudOrigin;
    authenticatedFetch;
    constructor(cloudOrigin, authenticatedFetch) {
        this.cloudOrigin = cloudOrigin;
        this.authenticatedFetch = authenticatedFetch;
        const origin = new URL(cloudOrigin);
        if (origin.protocol !== 'https:')
            throw new Error('Account escrow Cloud endpoint requires HTTPS');
    }
    async put(principalId, envelope) {
        const response = await this.authenticatedFetch(new URL(`/v1/files/account-escrow/${encodeURIComponent(principalId)}`, this.cloudOrigin), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope) });
        if (!response.ok)
            throw new Error(`Files account escrow upload failed (${response.status})`);
    }
    async get(principalId) {
        const response = await this.authenticatedFetch(new URL(`/v1/files/account-escrow/${encodeURIComponent(principalId)}`, this.cloudOrigin), { headers: { accept: 'application/json' } });
        if (!response.ok)
            throw new Error(`Files account escrow download failed (${response.status})`);
        return response.json();
    }
}
function context(principalId, accountKeyId) { return `sulla:files:account-escrow:v1:${JSON.stringify([principalId, accountKeyId])}`; }
function key(credential, principalId, accountKeyId) {
    if (credential.byteLength < 32)
        throw new Error('Account credential key must contain at least 32 bytes');
    return Buffer.from(hkdfSync('sha256', credential, Buffer.from(principalId), Buffer.from(`files-backup-escrow:${accountKeyId}`), 32));
}
export async function wrapAccountEscrow(input) {
    const wrappingKey = key(input.accountCredentialKey, input.principalId, input.accountKeyId);
    try {
        const plaintext = Buffer.from(JSON.stringify({ bundles: input.bundles }));
        const payload = await encryptWithKey(plaintext, wrappingKey, context(input.principalId, input.accountKeyId));
        plaintext.fill(0);
        const body = JSON.stringify(payload);
        return { format: 'sulla-files-account-escrow', version: 1, principalId: input.principalId, accountKeyId: input.accountKeyId, payload, sha256: createHash('sha256').update(body).digest('hex') };
    }
    finally {
        wrappingKey.fill(0);
    }
}
export async function unwrapAccountEscrow(envelope, accountCredentialKey) {
    if (envelope.format !== 'sulla-files-account-escrow' || envelope.version !== 1)
        throw new Error('Unsupported Files account escrow envelope');
    const body = JSON.stringify(envelope.payload);
    if (createHash('sha256').update(body).digest('hex') !== envelope.sha256)
        throw new Error('Files account escrow ciphertext digest mismatch');
    const wrappingKey = key(accountCredentialKey, envelope.principalId, envelope.accountKeyId);
    let plaintext;
    try {
        plaintext = await decryptWithKey(envelope.payload, wrappingKey, context(envelope.principalId, envelope.accountKeyId));
        const value = JSON.parse(Buffer.from(plaintext).toString('utf8'));
        if (!Array.isArray(value?.bundles))
            throw new Error('Files account escrow bundle is malformed');
        return value.bundles;
    }
    finally {
        wrappingKey.fill(0);
        plaintext?.fill(0);
    }
}
