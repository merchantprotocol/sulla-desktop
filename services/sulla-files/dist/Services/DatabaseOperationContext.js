// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { DatabaseOperationBatchRepository } from '../Repositories/DatabaseOperationBatchRepository.js';
import { DatabaseOperationReceiptRepository } from '../Repositories/DatabaseOperationReceiptRepository.js';
import { FolderGrantRepository } from '../Repositories/FolderGrantRepository.js';
import { FolderPurgeRepository } from '../Repositories/FolderPurgeRepository.js';
import { FolderSubtreeRepository } from '../Repositories/FolderSubtreeRepository.js';
import { OperationAuditRepository } from '../Repositories/OperationAuditRepository.js';
import { OperationFileRepository } from '../Repositories/OperationFileRepository.js';
import { OperationLockRepository } from '../Repositories/OperationLockRepository.js';
import { OperationPermissionRepository } from '../Repositories/OperationPermissionRepository.js';
import { OperationVersionRepository } from '../Repositories/OperationVersionRepository.js';
import { DatabaseOperationPolicy } from './DatabaseOperationPolicy.js';
import { SerializableTransaction } from './SerializableTransaction.js';
/**
 * The pool, cancellation registry and repositories shared by the receipt, folder and batch
 * services. Built once at composition; tests pass their own repositories or pool.
 */
export class DatabaseOperationContext {
    db;
    cancellation;
    files;
    versions;
    receipts;
    batches;
    audit;
    locks;
    subtree;
    grants;
    purge;
    permissions;
    transaction;
    policy;
    constructor(db, cancellation, files = new OperationFileRepository(), versions = new OperationVersionRepository(), receipts = new DatabaseOperationReceiptRepository(), batches = new DatabaseOperationBatchRepository(), audit = new OperationAuditRepository(), locks = new OperationLockRepository(), subtree = new FolderSubtreeRepository(), grants = new FolderGrantRepository(), purge = new FolderPurgeRepository(), permissions = new OperationPermissionRepository()) {
        this.db = db;
        this.cancellation = cancellation;
        this.files = files;
        this.versions = versions;
        this.receipts = receipts;
        this.batches = batches;
        this.audit = audit;
        this.locks = locks;
        this.subtree = subtree;
        this.grants = grants;
        this.purge = purge;
        this.permissions = permissions;
        this.transaction = new SerializableTransaction(db);
        this.policy = new DatabaseOperationPolicy(files, permissions);
    }
}
