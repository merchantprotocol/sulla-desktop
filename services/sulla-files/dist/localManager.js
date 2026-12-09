// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { TransactionRunner } from './FilesTransaction.js';
import { mkdir, realpath } from 'node:fs/promises';
import { sep } from 'node:path';
import { isProtectedPath } from './protectedFiles.js';
import { PublicationLifecyclePolicy } from './publicationLifecyclePolicy.js';
import { CollectionPolicyRepository } from './Repositories/CollectionPolicyRepository.js';
import { FilesMutationCoordinator } from './safeFilesystem.js';
import { queryNativeSourcePage } from './nativeSourcePaging.js';
import { Store } from './store.js';
import { NativeRootScanner } from './NativeRootScanner.js';
import { WatchedFolderRepository } from './Repositories/WatchedFolderRepository.js';
import { ScanProgress } from './ScanProgress.js';
import { TrackedPathFilter } from './TrackedPathFilter.js';
import { PathOperationRecovery } from './PathOperationRecovery.js';
import { PathOperationRepository } from './Repositories/PathOperationRepository.js';
import { TrashReceiptExpiry } from './TrashReceiptExpiry.js';
import { LegacyFolderSync } from './LegacyFolderSync.js';
import { NativePathOperationPublisher } from './NativePathOperationPublisher.js';
import { PathOperationPublishRepository } from './Repositories/PathOperationPublishRepository.js';
import { RemoteFilesClient } from './RemoteFilesClient.js';
import { RemotePurgeApplier } from './RemotePurgeApplier.js';
import { ReplicationPuller } from './ReplicationPuller.js';
import { LegacySyncRepository } from './Repositories/LegacySyncRepository.js';
import { RemotePurgeRepository } from './Repositories/RemotePurgeRepository.js';
import { ReplicationRepository } from './Repositories/ReplicationRepository.js';
import { FileRootRepository } from './Repositories/FileRootRepository.js';
import { TrackedRootCatalog } from './TrackedRootCatalog.js';
import { WatchedFileIngestor } from './WatchedFileIngestor.js';
import { NativeSourceOperations } from './NativeSourceOperations.js';
import { NativeCustody } from './NativeCustody.js';
import { TrackedFuseMount } from './TrackedFuseMount.js';
import { TrackedFileRepository } from './Repositories/TrackedFileRepository.js';
/** Resolve symlinks before allowing plaintext watched files beside private storage. */
export async function assertSeparateStorageRoots(filesRoot, dataRoot, chunkRoot) {
    const [files, data, chunks] = await Promise.all([realpath(filesRoot), realpath(dataRoot), realpath(chunkRoot)]);
    const contains = (parent, child) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
    for (const privateRoot of [data, chunks]) {
        if (contains(files, privateRoot) || contains(privateRoot, files))
            throw new Error('Files watched folder must not overlap private data or chunk storage');
    }
}
export class LocalFilesManager {
    db;
    config;
    indexer;
    rootCollections;
    store;
    publicationLifecyclePolicy;
    collectionPolicyRepository;
    collectionId;
    stopped = false;
    running;
    paused;
    lastError;
    syncTimer;
    mutations;
    rootMutations = new Map();
    roots;
    nativeSources;
    progress = new ScanProgress();
    rootRepository;
    catalog;
    recovery;
    trashExpiry;
    puller;
    legacySync;
    publisher;
    files;
    custody;
    mount;
    ingestor;
    onVersionCommitted;
    scanner;
    get nativeJournal() { return this.custody.journal; }
    operationCustody() {
        const locked = (operation) => {
            const roots = [...this.rootMutations.entries()].sort(([a], [b]) => a.localeCompare(b));
            const acquire = (index) => index === roots.length ? operation() : roots[index][1].runExclusive([], () => acquire(index + 1));
            return acquire(0);
        };
        return {
            run: (operation) => this.serial(() => locked(async () => {
                await this.recoverPathOperations();
                try {
                    const result = await operation();
                    await this.recoverPathOperations();
                    return result;
                }
                catch (error) {
                    try {
                        await this.recoverPathOperations();
                    }
                    catch {
                        throw Object.assign(new Error('Native operation requires preserved-artifact reconciliation'), { status: 409, code: 'recovery-required' });
                    }
                    throw error;
                }
            })),
            publish: (client, receipt, undo) => this.nativeJournal.publish(client, receipt, undo),
            occupied: (collectionId, path) => this.nativeJournal.occupied(collectionId, path),
            folders: (collectionId, path, files) => this.nativeJournal.folders(collectionId, path, files),
            folderSnapshot: (collectionId, path, files) => this.nativeJournal.folderSnapshot(collectionId, path, files),
            available: () => FilesMutationCoordinator.atomicRenameAvailable(),
        };
    }
    async disposeTrashReceipt(receiptId) {
        return this.serial(async () => {
            await this.recoverPathOperations();
            return this.nativeJournal.dispose(receiptId);
        });
    }
    expireTrashReceipts(now = new Date()) {
        return this.serial(() => this.trashExpiry.expire(now));
    }
    async originalRevealTarget(file) {
        return this.serial(() => this.custody.originalRevealTarget(file));
    }
    /**
     * store: the process-wide chunk store, so reads of evicted chunks hydrate through the chunk cache.
     * rootCollections: root id → home collection id, shared with every root collaborator; starts empty unless a caller binds roots up front.
     */
    constructor(db, config, indexer, mutations, store, publicationLifecyclePolicy, collectionPolicyRepository, rootCollections = new Map()) {
        this.db = db;
        this.config = config;
        this.indexer = indexer;
        this.rootCollections = rootCollections;
        this.store = store ?? new Store(config.chunkRoot);
        this.publicationLifecyclePolicy = publicationLifecyclePolicy ?? new PublicationLifecyclePolicy();
        this.collectionPolicyRepository = collectionPolicyRepository ?? new CollectionPolicyRepository();
        this.paused = config.paused;
        this.roots = (config.fileRoots ?? (config.filesRoot ? [{ id: 'default', name: 'Sulla Files', path: config.filesRoot, syncMode: config.serverUrl ? 'server' : 'local', paused: config.paused, exclusions: [], primary: true }] : []))
            .filter(root => !TrackedPathFilter.isSensitive(root.path));
        this.mutations = mutations ?? new FilesMutationCoordinator(config.filesRoot ?? config.dataRoot);
        for (const root of this.roots)
            this.rootMutations.set(root.id, root.primary ? this.mutations : new FilesMutationCoordinator(root.path));
        this.rootRepository = new FileRootRepository(db);
        const pathOperations = new PathOperationRepository(db);
        this.recovery = new PathOperationRecovery(pathOperations, this.mutations, this.rootMutations, () => this.nativeJournal);
        this.trashExpiry = new TrashReceiptExpiry(pathOperations, new TransactionRunner(db), () => this.nativeJournal);
        const transactions = new TransactionRunner(db);
        const remote = new RemoteFilesClient(config);
        const rootFor = (collectionId) => this.rootForCollection(collectionId);
        const purges = new RemotePurgeApplier(new RemotePurgeRepository(db), pathOperations, this.recovery, transactions, this.rootMutations, rootFor, () => this.nativeJournal);
        this.puller = new ReplicationPuller(db, config, this.store, remote, new ReplicationRepository(db), purges, transactions, this.collectionPolicyRepository, this.publicationLifecyclePolicy, rootFor, indexer);
        this.publisher = new NativePathOperationPublisher(config, this.rootCollections, new PathOperationPublishRepository(db), this.recovery, transactions, { afterPublish: async () => {
                this.indexer?.wake();
                await this.scanFolder();
                if (!this.paused)
                    await this.syncNow();
            } });
        this.legacySync = new LegacyFolderSync(db, config, this.store, this.roots, this.rootCollections, this.progress, remote, new LegacySyncRepository(db), this.puller, transactions, this.collectionPolicyRepository, { homeCollectionId: () => this.collectionId, rootFor });
        this.catalog = new TrackedRootCatalog(db, config, this.roots, this.rootCollections, this.rootRepository);
        this.ingestor = new WatchedFileIngestor(db, config, this.store, indexer, undefined, undefined, undefined, collectionId => this.onVersionCommitted?.(collectionId));
        this.scanner = new NativeRootScanner(config, this.roots, this.rootCollections, new WatchedFolderRepository(db), this.ingestor, this.progress);
        this.files = new TrackedFileRepository(db);
        this.custody = new NativeCustody(db, config, this.store, this.roots, this.rootCollections, this.rootMutations, this.files, (pinned, hash) => this.recovery.verifyPinned(pinned, hash));
        this.mount = new TrackedFuseMount(config, this.store, this.files, this.rootMutations, { serial: operation => this.serial(operation), scanRoot: root => this.scanRoot(root),
            rootIn: collectionId => this.roots.find(candidate => this.rootCollections.get(candidate.id) === collectionId), rootFor: collectionId => this.rootForCollection(collectionId) });
        this.nativeSources = new NativeSourceOperations(db, { serial: operation => this.serial(operation), fuseRow: fileId => this.fuseRow(fileId) });
    }
    setCloudCommitWakeup(wakeup) { this.onVersionCommitted = wakeup; }
    async initialize(beforeScan) {
        this.stopped = false;
        await mkdir(this.config.dataRoot, { recursive: true, mode: 0o700 });
        await mkdir(this.config.chunkRoot, { recursive: true, mode: 0o700 });
        if (!this.config.filesRoot) {
            this.collectionId = await this.ensureCollection({
                id: 'default', name: 'Sulla Files', path: '', syncMode: this.config.serverUrl ? 'server' : 'local', paused: false, exclusions: [], primary: true,
            });
            await this.catalog.detachAll();
            await this.reconcileNativeSourceOperations();
            await beforeScan?.();
            return;
        }
        for (const root of this.roots)
            await mkdir(root.path, { recursive: true, mode: 0o700 });
        for (const root of this.roots)
            await assertSeparateStorageRoots(root.path, this.config.dataRoot, this.config.chunkRoot);
        const primaryCollection = await this.catalog.registerConfigured();
        if (primaryCollection)
            this.collectionId = primaryCollection;
        await this.recoverPathOperations();
        await this.reconcileNativeSourceOperations();
        await beforeScan?.();
        const saved = await this.rootRepository.savedRuntimeState();
        if (saved) {
            this.paused ||= saved.paused;
            this.lastError = saved.last_error;
            this.progress.lastScanAt = saved.last_scan_at?.toISOString?.();
            this.progress.lastSyncAt = saved.last_sync_at?.toISOString?.();
        }
        await this.rescan();
        this.syncTimer = setInterval(() => this.sync().catch(error => this.fail(error)), 15_000);
        this.syncTimer.unref();
    }
    async close() {
        this.stopped = true;
        if (this.syncTimer)
            clearInterval(this.syncTimer);
        await this.mutations.runExclusive(['.'], () => Promise.resolve()).catch(() => undefined);
    }
    status() {
        const progress = this.progress;
        return { state: this.paused ? 'paused' : this.lastError ? 'error' : this.running ? 'syncing' : 'synced', pendingFiles: progress.pendingFiles, pendingBytes: progress.pendingBytes, processedBytes: progress.processedBytes, totalBytes: progress.totalBytes, estimatedSeconds: progress.estimatedSeconds(Boolean(this.running)), lastError: this.lastError, lastScanAt: progress.lastScanAt, lastSyncAt: progress.lastSyncAt, serverConfigured: Boolean(this.config.serverUrl), legacyImport: this.config.legacyPreflight };
    }
    async nativeCollectionId() {
        this.collectionId ??= await this.ensureCollection({
            id: 'default', name: 'Sulla Files', path: '', syncMode: this.config.serverUrl ? 'server' : 'local', paused: false, exclusions: [], primary: true,
        });
        return this.collectionId;
    }
    ingestNativeSource(input, ingest) {
        return this.nativeSources.ingest(input, ingest);
    }
    planNativePublication(input) { return this.nativeSources.planPublication(input); }
    finishNativePublication(operationId, proof, error) { return this.nativeSources.finishPublication(operationId, proof, error); }
    reselectInterruptedNativePublication(input) {
        return this.nativeSources.reselectInterruptedPublication(input);
    }
    finishNativePublicationConflict(operationId, input) {
        return this.nativeSources.finishPublicationConflict(operationId, input);
    }
    nativePublicationActions() { return this.nativeSources.publicationActions(); }
    /** Keyset-paginated native source inventory; see queryNativeSourcePage. */
    async listNativeSources(page = {}) {
        return queryNativeSourcePage(this.db, page);
    }
    revalidateNativeSessions(handles, replaceExisting = true) { return this.nativeSources.revalidateSessions(handles, replaceExisting); }
    fuseWriteNative(fileId, expectedVersionId, expectedSourceHash, bytes, actor, ingest, preserveConflict) {
        return this.nativeSources.fuseWrite(fileId, expectedVersionId, expectedSourceHash, bytes, actor, ingest, preserveConflict);
    }
    reconcileNativeSourceOperations() { return this.nativeSources.reconcileAfterRestart(); }
    listRoots() { return this.catalog.list(); }
    /** Register a Desktop-brokered host root without exposing its host path to the container. */
    async attachBrokeredRoot(input) {
        const { root, collectionId } = await this.catalog.attachBrokered(input);
        if (input.id === 'default')
            this.collectionId = collectionId;
        return root;
    }
    brokeredScanState(id, input) { return this.catalog.brokeredScanState(id, input); }
    /** Experimental Files mount view over watched roots and indexed native sources. */
    fuseSnapshot(collectionId) { return this.mount.snapshot(collectionId); }
    fuseRead(fileId) { return this.mount.read(fileId); }
    fuseWrite(fileId, expectedVersionId, expectedSourceHash, bytes, actor) {
        return this.mount.write(fileId, expectedVersionId, expectedSourceHash, bytes, actor);
    }
    fuseRow(fileId) { return this.mount.row(fileId); }
    readStoredVersion(fileId, versionId) { return this.mount.readStoredVersion(fileId, versionId); }
    configureRoot(id, input) {
        return this.catalog.configure(id, input, () => this.rescan());
    }
    detachRoot(id) { return this.catalog.detach(id); }
    async recent(limit, exactPath) {
        const rows = await this.files.recent(exactPath ?? null, Math.max(1, Math.min(Number.isFinite(limit) ? limit : 4, 100)));
        const syncState = this.status().state;
        return rows.filter(row => !isProtectedPath(row.path)).map(row => ({ id: row.id, path: row.path, mime: row.mime, size: Number(row.size), updatedAt: row.updated_at, conflict: row.conflict, durationSeconds: row.duration_seconds == null ? undefined : Number(row.duration_seconds), syncState: row.residency_state === 'online-only' ? 'online-only' : syncState === 'error' ? 'error' : syncState === 'syncing' ? 'syncing' : 'synced' }));
    }
    async setPaused(paused) {
        this.paused = paused;
        await this.rootRepository.setRuntimePaused(paused);
        if (!paused)
            await this.sync();
        return this.status();
    }
    async watchedPathCoverage(collectionId, items) {
        if (![...this.rootCollections.values()].includes(collectionId))
            return 0;
        let covered = 0;
        for (const item of items) {
            const watched = new Set(await this.files.watchedUnder(collectionId, item.sourcePath, item.folder));
            covered += item.fileSnapshots.filter(file => watched.has(file.id)).length;
        }
        return covered;
    }
    async applyPathOperations(action, items, actor) {
        const fileId = items[0]?.fileSnapshots[0]?.id;
        const collectionId = fileId ? await this.publisher.collectionOf(fileId) : undefined;
        const root = this.roots.find(item => this.rootCollections.get(item.id) === collectionId);
        if (!root)
            throw Object.assign(new Error('The watched Files root is unavailable'), { status: 409 });
        const paths = items.flatMap(item => [item.sourcePath, item.targetPath]);
        const mutations = this.rootMutations.get(root.id);
        return this.serial(() => mutations.runExclusive(paths, () => this.applyPathOperationsNow(action, items, actor, root, mutations)));
    }
    applyPathOperationsNow(action, items, actor, root, mutations) {
        return this.publisher.publish(action, items, actor, root, mutations);
    }
    /** Reconcile durable native publications before the watcher can infer changes. */
    recoverPathOperations() { return this.recovery.recoverAll(); }
    recoverRemotePurgeOperation(input) { return this.recovery.recoverRemotePurge(input); }
    verifyOperationPinned(pinned, expectedHash) { return this.recovery.verifyPinned(pinned, expectedHash); }
    async rescan() { return this.serial(async () => { await this.recoverPathOperations(); await this.scanFolder(); if (!this.paused)
        await this.syncNow(); }); }
    async sync() { if (this.paused || !this.config.serverUrl)
        return; return this.serial(() => this.syncNow()); }
    async serial(operation) {
        return this.mutations.runExclusive(['.'], async () => {
            if (this.stopped)
                throw new Error('Files is locked');
            const result = operation().then(value => { this.lastError = undefined; return value; }).catch(error => { this.fail(error); throw error; });
            const running = result.then(() => undefined);
            this.running = running;
            try {
                await running;
                return await result;
            }
            finally {
                if (this.running === running)
                    this.running = undefined;
            }
        });
    }
    fail(error) { this.lastError = error instanceof Error ? error.message : String(error); this.rootRepository.markRuntimeError(this.lastError).catch(dbError => console.error('[SullaFiles] failed to record runtime error', dbError)); }
    ensureCollection(root) { return this.catalog.ensureCollection(root); }
    safe(relativePath, root = this.roots.find(item => item.primary)) { return TrackedPathFilter.inside(root, relativePath); }
    rootForCollection(collectionId) {
        const root = this.roots.find(candidate => this.rootCollections.get(candidate.id) === collectionId);
        if (!root)
            throw Object.assign(new Error('Collection is not mapped to a configured Files root'), { status: 404 });
        return root;
    }
    scanFolder() { return this.scanner.scanAll(); }
    scanRoot(root) { return this.scanner.scanRoot(root); }
    ingest(root, collectionId, filePath, mtimeMs, old, missing) {
        return this.ingestor.ingest(root, collectionId, filePath, mtimeMs, old, missing);
    }
    syncNow() { return this.legacySync.syncNow(); }
    pull(entry) { return this.puller.pull(entry); }
}
