// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { TransactionRunner } from '../FilesTransaction.js';
import { RecordingMetadataRepository } from '../Repositories/RecordingMetadataRepository.js';
import { UNINDEXED_SYSTEM_AREAS } from '../systemAreaIngest.js';
/** Final, lock-protected persistence boundary for transcript-derived plaintext. */
export class RecordingEnrichmentWriter {
    transactions;
    metadata;
    constructor(transactions, metadata) {
        this.transactions = transactions;
        this.metadata = metadata;
    }
    static forPool(db) {
        return new RecordingEnrichmentWriter(new TransactionRunner(db), new RecordingMetadataRepository(db));
    }
    persist(output) {
        return this.transactions.run('recording-enrichment-persist', async (client) => {
            const metadata = this.metadata.on(client);
            const file = await metadata.lockEligibility(output.fileId);
            if (!file || file.deleted_at || file.protected || UNINDEXED_SYSTEM_AREAS.has(file.system_area)) {
                await metadata.purgeFile(output.fileId);
                return 'abandoned-ineligible';
            }
            if (file.current_version_id !== output.versionId) {
                await metadata.deleteVersionJob(output.versionId);
                return 'abandoned-stale';
            }
            await metadata.store(output, output.transcript.map(segment => segment.text).join(' '));
            return 'stored';
        });
    }
}
