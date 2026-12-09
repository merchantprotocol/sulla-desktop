// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { HttpError } from '../Http/HttpError.js';
/**
 * Plain, read-only mirroring of Desktop-owned system-area content (such as published Use Cases)
 * into Files. Creates no native-source rows, handles, publication planning or recovery state:
 * system areas are one-way inputs. An unchanged file (same manifest as its current version) is a
 * no-op, so a Desktop restart never creates new versions of unchanged files.
 *
 * The Logs collection is the Files service's internal audit store: never a mirroring target and
 * never search-indexed. The legacy skip-search header is accepted but cannot change that.
 */
export class SystemAreaMirror {
    transactions;
    repository;
    static skipSearchIndexHeader = 'x-sulla-files-skip-search-index';
    static unindexedAreas = new Set(['logs']);
    static mirroredAreas = new Set(['sulla']);
    constructor(transactions, repository) {
        this.transactions = transactions;
        this.repository = repository;
    }
    static isSystemArea(systemArea) {
        return typeof systemArea === 'string' && SystemAreaMirror.mirroredAreas.has(systemArea);
    }
    static shouldSkipSearchIndex(_headerValue, systemArea) {
        return typeof systemArea === 'string' && SystemAreaMirror.unindexedAreas.has(systemArea);
    }
    /**
     * Stores one system-area file. `insertVersion` writes the chunks/version (reusing `existing`
     * when the path already has a file); `lockNamespace` serialises namespace changes in the collection.
     */
    mirror(input, steps) {
        return this.transactions.run('system-area-ingest', async (client) => {
            await steps.lockNamespace(client, input.collectionId);
            const existing = await this.repository.lockFileAtPath(client, input.collectionId, input.path);
            if (existing?.current_version_id && !existing.deleted_at && existing.manifest_hash === input.manifestHash) {
                return { id: existing.id, current_version_id: existing.current_version_id, unchanged: true };
            }
            if (existing && !input.baseVersionId)
                throw new HttpError(428, 'An existing Files document requires the original base version');
            if (input.baseVersionId && (existing?.current_version_id !== input.baseVersionId || existing?.deleted_at))
                throw new HttpError(409, 'Files version changed while preparing the mirror');
            const inserted = await steps.insertVersion(client, existing ? { id: existing.id, current_version_id: existing.current_version_id } : undefined);
            if (input.skipSearchIndex)
                await this.repository.skipSearchIndex(client, inserted.id, inserted.current_version_id);
            return { id: inserted.id, current_version_id: inserted.current_version_id, unchanged: false };
        });
    }
}
