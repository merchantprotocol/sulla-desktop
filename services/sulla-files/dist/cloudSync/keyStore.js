// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { randomBytes } from 'node:crypto';
import { decrypt, encrypt } from '../crypto.js';
function context(collectionId, keyVersion) {
    return `sulla:files:cloud-root:v1:${collectionId}:${keyVersion}`;
}
/**
 * Local at-rest storage for the cloud sync root key R. R is wrapped with the
 * collection's random data key, which FilesKeyring itself keeps only under the
 * Files master. This envelope never leaves the VM; nothing here reaches Cloud.
 */
export class CloudRootKeyStore {
    keyring;
    constructor(keyring) {
        this.keyring = keyring;
    }
    /** Caller owns the returned root and must zero it. */
    async create(collectionId, keyVersion) {
        const root = randomBytes(32);
        try {
            return { root, wrapped: await this.wrap(collectionId, keyVersion, root) };
        }
        catch (error) {
            root.fill(0);
            throw error;
        }
    }
    async wrap(collectionId, keyVersion, root) {
        const keys = await this.keyring.keys(collectionId);
        return encrypt(root, keys.data, context(collectionId, keyVersion));
    }
    /** Caller owns the returned root and must zero it. */
    async unwrap(collectionId, keyVersion, wrapped) {
        const keys = await this.keyring.keys(collectionId);
        const root = await decrypt(wrapped, keys.data, context(collectionId, keyVersion));
        if (root.length !== 32) {
            root.fill(0);
            throw new Error('Invalid cloud sync root key');
        }
        const copy = Buffer.from(root);
        root.fill(0);
        return copy;
    }
}
/** Existing per-user Files keyring behavior. */
export class LocalEscrowRootKeyProvider extends CloudRootKeyStore {
}
/** Organization roots are acquired from an injected keyring port; there is deliberately no escrow fallback. */
export class OrgRootKeyProvider {
    source;
    constructor(source) {
        this.source = source;
    }
    async create(collectionId, keyVersion) {
        const supplied = await this.source.get(collectionId, keyVersion);
        const root = Buffer.isBuffer(supplied) ? supplied : Buffer.from(supplied);
        if (root.length !== 32) {
            root.fill(0);
            throw new Error('Invalid organization root key');
        }
        return { root, wrapped: await this.wrap(collectionId, keyVersion, root) };
    }
    async wrap(_collectionId, _keyVersion, root) {
        if (root.length !== 32)
            throw new Error('Invalid organization root key');
        // Marker only: the root itself is held by the org keyring and is never escrowed here.
        return { version: 1, algorithm: 'xchacha20-poly1305', nonce: 'org-key-source', ciphertext: 'org-key-source' };
    }
    async unwrap(collectionId, keyVersion, _wrapped) {
        const supplied = await this.source.get(collectionId, keyVersion);
        const root = Buffer.isBuffer(supplied) ? supplied : Buffer.from(supplied);
        if (root.length !== 32) {
            root.fill(0);
            throw new Error('Invalid organization root key');
        }
        return root;
    }
}
export class CollectionVaultEscrowPolicy {
    sources;
    constructor(sources) {
        this.sources = sources;
    }
    async assertAllowed(collectionId) {
        const source = await this.sources.rootKeySource(collectionId);
        if (source === 'org')
            throw Object.assign(new Error('Organization collection roots cannot use Vault escrow'), { status: 403 });
        if (source !== 'local')
            throw Object.assign(new Error('Cloud sync collection not found'), { status: 404 });
    }
}
export class CollectionRootKeyProviderSelector {
    sources;
    local;
    organization;
    constructor(sources, local, organization) {
        this.sources = sources;
        this.local = local;
        this.organization = organization;
    }
    async provider(collectionId) {
        const source = await this.sources.rootKeySource(collectionId);
        if (!source)
            throw new Error('Cloud sync collection not found');
        if (source === 'org')
            return this.organization;
        if (source === 'local')
            return this.local;
        throw new Error('Unsupported collection root key source');
    }
    async create(collectionId, keyVersion) { return (await this.provider(collectionId)).create(collectionId, keyVersion); }
    async wrap(collectionId, keyVersion, root) { return (await this.provider(collectionId)).wrap(collectionId, keyVersion, root); }
    async unwrap(collectionId, keyVersion, wrapped) { return (await this.provider(collectionId)).unwrap(collectionId, keyVersion, wrapped); }
}
