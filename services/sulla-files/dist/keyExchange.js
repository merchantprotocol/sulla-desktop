// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { timingSafeEqual } from 'node:crypto';
import { generateX25519RecipientKeyPair, openFilesKeyBundle, } from '@sulla/vault-crypto';
import { TransactionRunner } from './FilesTransaction.js';
import { FilesKeyBundleRecovery } from './keyBundleRecovery.js';
import { CollectionKeyRepository } from './Repositories/CollectionKeyRepository.js';
import { RemoteKeyRecoveryRepository } from './Repositories/RemoteKeyRecoveryRepository.js';
/**
 * Proves that Vault can recover the exact current random collection keys.
 * Only opaque envelopes cross the service boundary; recovered key bytes are
 * compared in memory, zeroed, and never returned to callers.
 */
export class SecureCollectionKeyExchange {
    db;
    keyring;
    authority;
    recovery;
    collectionKeys;
    remoteRecovery;
    transactions;
    constructor(db, keyring, authority, recovery = new FilesKeyBundleRecovery(db, keyring, authority), collectionKeys = new CollectionKeyRepository(db), remoteRecovery = new RemoteKeyRecoveryRepository(db), transactions = new TransactionRunner(db)) {
        this.db = db;
        this.keyring = keyring;
        this.authority = authority;
        this.recovery = recovery;
        this.collectionKeys = collectionKeys;
        this.remoteRecovery = remoteRecovery;
        this.transactions = transactions;
    }
    async verifyRemoteRecoverability(collectionId) {
        const row = await this.currentContext(collectionId);
        if (row.key_origin !== 'random' || row.compatibility_state !== 'native') {
            throw new Error('Online-only requires a native random collection key');
        }
        const context = {
            collectionId: row.collection_id,
            principalId: row.owner_user_id,
            keyVersion: Number(row.key_version),
            epoch: Number(row.key_epoch),
        };
        const bundle = await this.recovery.enrollCollection(collectionId);
        if (!sameContext(bundle.context, context))
            throw new Error('Persisted recovery bundle context is stale');
        const device = await generateX25519RecipientKeyPair();
        const local = await this.keyring.copyKeys(collectionId);
        let recovered;
        try {
            const envelope = await this.authority.authorizeDeviceRecovery({ context, devicePublicKey: device.publicKey });
            recovered = await openFilesKeyBundle(envelope, context, 'device-recovery', device.publicKey, device.privateKey);
            if (!equal(local.data, recovered.dataKey) || !equal(local.dedup, recovered.dedupKey)) {
                throw new Error('Remote custody recovered different collection keys');
            }
            await this.transactions.run('files-remote-key-recovery', async (client) => {
                const current = await this.currentContext(collectionId, client);
                if (!sameRowContext(current, context) || current.key_origin !== 'random' || current.compatibility_state !== 'native') {
                    throw new Error('Collection key context changed during remote recovery verification');
                }
                await this.remoteRecovery.recordVerified(context, bundle.authorityKeyId, client);
            });
            return context;
        }
        finally {
            device.privateKey.fill(0);
            local.data.fill(0);
            local.dedup.fill(0);
            recovered?.dataKey.fill(0);
            recovered?.dedupKey.fill(0);
        }
    }
    async currentContext(collectionId, query = this.db) {
        const row = await this.collectionKeys.lockKeyContext(collectionId, query);
        if (!row)
            throw new Error('Collection key context is unavailable');
        return row;
    }
}
function sameContext(left, right) {
    return left.collectionId === right.collectionId && left.principalId === right.principalId &&
        left.keyVersion === right.keyVersion && left.epoch === right.epoch;
}
function sameRowContext(row, context) {
    return row.collection_id === context.collectionId && row.owner_user_id === context.principalId &&
        Number(row.key_version) === context.keyVersion && Number(row.key_epoch) === context.epoch;
}
function equal(left, right) {
    return left.byteLength === right.byteLength && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}
