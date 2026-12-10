// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { PgCloudChunkMapRepository } from '../Repositories/CloudChunkMapRepository.js';
import { PgCloudCollectionCatalogRepository } from '../Repositories/CloudCollectionCatalogRepository.js';
import { PgCloudFileHeadRepository } from '../Repositories/CloudFileHeadRepository.js';
import { PgCloudOperationQueueRepository } from '../Repositories/CloudOperationQueueRepository.js';
import { PgCloudPushProgressRepository } from '../Repositories/CloudPushProgressRepository.js';
import { PgCloudRemoteFileRepository } from '../Repositories/CloudRemoteFileRepository.js';
import { PgCloudRemoteFolderRepository } from '../Repositories/CloudRemoteFolderRepository.js';
import { PgCloudSyncStateRepository } from '../Repositories/CloudSyncStateRepository.js';
/** Everything the puller needs, routed to the repository that owns each table. */
export class CloudPullStore {
    heads;
    files;
    folders;
    state;
    constructor(heads, files, folders, state) {
        this.heads = heads;
        this.files = files;
        this.folders = folders;
        this.state = state;
    }
    cloudHeadPages(collectionId) { return this.heads.cloudHeadPages(collectionId); }
    hasLocalVersion(versionId) { return this.files.hasLocalVersion(versionId); }
    isCloudVersion(versionId) { return this.files.isCloudVersion(versionId); }
    versionParent(versionId) { return this.files.versionParent(versionId); }
    localFile(collectionId, fileId) { return this.files.localFile(collectionId, fileId); }
    forkLocalVersion(input) { return this.files.forkLocalVersion(input); }
    applyRemoteVersion(input) { return this.files.applyRemoteVersion(input); }
    applyRemoteFolderVersion(input) { return this.folders.applyRemoteFolderVersion(input); }
    recordCloudHead(collectionId, remote) { return this.heads.recordCloudHead(collectionId, remote); }
    saveVerifiedHead(collectionId, head) { return this.state.saveVerifiedHead(collectionId, head); }
    cloudFolderPath(collectionId, fileId) { return this.folders.cloudFolderPath(collectionId, fileId); }
}
/** What the uploader reads and records while staging one version. */
export class CloudPushStore {
    progress;
    chunks;
    heads;
    constructor(progress, chunks, heads) {
        this.progress = progress;
        this.chunks = chunks;
        this.heads = heads;
    }
    pushCursor(collectionId) { return this.progress.pushCursor(collectionId); }
    chunkSize(collectionId, chunkId) { return this.chunks.chunkSize(collectionId, chunkId); }
    uploadedCopy(collectionId, localChunkId) { return this.chunks.uploadedCopy(collectionId, localChunkId); }
    recordSealedChunk(collectionId, localChunkId, cloudChunkId, cipherSha256, cipherBytes) {
        return this.chunks.recordSealedChunk(collectionId, localChunkId, cloudChunkId, cipherSha256, cipherBytes);
    }
    cloudHead(collectionId, fileId) { return this.heads.cloudHead(collectionId, fileId); }
}
/** Builds every cloud-sync repository once, at composition, around one pool and one actor. */
export class CloudSyncRepositories {
    catalog;
    state;
    operations;
    chunks;
    heads;
    progress;
    pull;
    push;
    constructor(db, actor) {
        this.catalog = new PgCloudCollectionCatalogRepository(db);
        this.state = new PgCloudSyncStateRepository(db);
        this.operations = new PgCloudOperationQueueRepository(db);
        this.chunks = new PgCloudChunkMapRepository(db);
        this.heads = new PgCloudFileHeadRepository(db);
        this.progress = new PgCloudPushProgressRepository(db, this.heads);
        this.pull = new CloudPullStore(this.heads, new PgCloudRemoteFileRepository(db, actor, this.heads), new PgCloudRemoteFolderRepository(db, actor, this.heads), this.state);
        this.push = new CloudPushStore(this.progress, this.chunks, this.heads);
    }
}
