// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { randomUUID } from 'node:crypto';
import { streamingStateHash } from './stateHashStream.js';
import { openManifest } from './envelope.js';
import { assertNamespaceCommitBinding, assertRemoteMatchesManifest, CloudSyncIntegrityError, conflictPath, parseManifestPlain, parseRemoteVersion, validateHeadAdvance, } from './validation.js';
export const CHANGES_PAGE_LIMIT = 500;
/**
 * Pull = fetch every page since lastSeq, verify the head and every manifest
 * before touching local state, then apply in seq order. Conflicts keep both:
 * an unpushed local edit is copied to a new file before the remote version
 * lands on the original fileId.
 */
export class CloudPuller {
    api;
    repository;
    content;
    deviceName;
    now;
    constructor(api, repository, content, deviceName, now = () => new Date()) {
        this.api = api;
        this.repository = repository;
        this.content = content;
        this.deviceName = deviceName;
        this.now = now;
    }
    async pull(state, root) {
        const { versions, head } = await this.fetchAll(state);
        await validateHeadAdvance(root, head, {
            collectionId: state.collectionId,
            keyVersion: state.keyVersion,
            lastSeq: state.lastSeq,
            lastMac: state.head?.mac ?? '',
        });
        if (versions.some(version => version.seq > head.seq))
            throw new CloudSyncIntegrityError('cloud versions are newer than the cloud head');
        const opened = await this.openAll(state, root, versions);
        await this.assertStateHash(state.collectionId, opened, head);
        let applied = 0;
        let conflicts = 0;
        for (const version of opened) {
            const outcome = await this.applyOne(state, root, version);
            if (outcome !== 'known')
                applied += 1;
            if (outcome === 'forked')
                conflicts += 1;
        }
        await this.repository.saveVerifiedHead(state.collectionId, head);
        return { applied, conflicts, head };
    }
    /** Pages through changes until caught up. Versions sharing the last seq of a full page are re-read, never skipped. */
    async fetchAll(state) {
        const byId = new Map();
        let since = state.lastSeq;
        let head;
        for (;;) {
            const page = await this.api.changes(state.collectionId, since, CHANGES_PAGE_LIMIT);
            head = page.head;
            const parsed = page.versions.map(value => parseRemoteVersion(value, state.collectionId, state.keyVersion));
            for (const version of parsed) {
                if (version.seq <= state.lastSeq)
                    continue;
                byId.set(version.versionId, version);
            }
            if (parsed.length < CHANGES_PAGE_LIMIT)
                break;
            const maxSeq = Math.max(...parsed.map(version => version.seq));
            const next = maxSeq - 1 > since ? maxSeq - 1 : maxSeq;
            if (next <= since)
                throw new CloudSyncIntegrityError('cloud changes paging did not advance');
            since = next;
        }
        const versions = [...byId.values()].sort((left, right) => left.seq - right.seq || left.versionId.localeCompare(right.versionId));
        return { versions, head: head };
    }
    async openAll(state, root, versions) {
        const opened = [];
        const batchParents = new Map();
        const folderPaths = new Map();
        for (const remote of versions) {
            let plain;
            try {
                plain = await openManifest(root, remote.manifest);
            }
            catch {
                throw new CloudSyncIntegrityError('cloud manifest failed authentication');
            }
            const parsed = parseManifestPlain(plain, remote);
            let manifest = parsed.v === 2
                ? await this.normalizeNamespaceManifest(state.collectionId, remote, parsed, folderPaths)
                : parsed;
            if (manifest.parentVersionId !== remote.parentVersionId && remote.parentVersionId &&
                await this.isLegacyCloudAncestor(remote.parentVersionId, manifest.parentVersionId, batchParents)) {
                manifest = { ...manifest, parentVersionId: remote.parentVersionId };
            }
            assertRemoteMatchesManifest(remote, manifest);
            batchParents.set(remote.versionId, manifest.parentVersionId);
            if (manifest.kind === 'folder' && !manifest.deleted)
                folderPaths.set(remote.fileId, manifest.path);
            opened.push({ remote, manifest });
        }
        return opened;
    }
    async normalizeNamespaceManifest(collectionId, remote, manifest, folderPaths) {
        assertNamespaceCommitBinding(remote, manifest);
        let parentPath = null;
        if (manifest.parentFolderId) {
            parentPath = folderPaths.get(manifest.parentFolderId) ?? await this.repository.cloudFolderPath?.(collectionId, manifest.parentFolderId) ?? null;
            if (!parentPath)
                throw new CloudSyncIntegrityError('namespace parent folder is unavailable');
        }
        const path = parentPath ? `${parentPath}/${manifest.name}` : manifest.name;
        const mtime = new Date(manifest.mtime);
        if (!Number.isFinite(mtime.getTime()))
            throw new CloudSyncIntegrityError('namespace modification time is invalid');
        return {
            v: 1,
            path,
            kind: manifest.kind,
            mime: manifest.mime ?? (manifest.kind === 'folder' ? 'application/x-directory' : 'application/octet-stream'),
            size: manifest.size,
            mtime: mtime.toISOString(),
            sha256: manifest.sha256 ?? '0'.repeat(64),
            chunks: manifest.chunks,
            deleted: manifest.deleted,
            parentVersionId: manifest.parentVersionId,
        };
    }
    /**
     * Cloud saves before 2026-10-31 copied the replaced manifest's own parent, so the authenticated
     * parent is an earlier ancestor (the grandparent, or older after repeated Cloud saves). Accept
     * only a manifest parent that really is an ancestor of the version the commit builds on.
     * Any other mismatch still fails closed.
     */
    async isLegacyCloudAncestor(parentVersionId, manifestParent, batchParents) {
        let cursor = parentVersionId;
        for (let depth = 0; depth < 64 && cursor; depth++) {
            const next = batchParents.has(cursor)
                ? batchParents.get(cursor)
                : await this.repository.versionParent?.(cursor);
            if (next === undefined)
                return false;
            if (next === manifestParent)
                return true;
            cursor = next;
        }
        return false;
    }
    /** stateHash is over every file's cloud head after this page, never over local files (which may hold unpushed edits). */
    async assertStateHash(collectionId, opened, head) {
        const overrides = opened.map(({ remote }) => ({ fileId: remote.fileId, versionId: remote.versionId, deleted: remote.deleted }));
        if (await streamingStateHash(this.repository.cloudHeadPages(collectionId), overrides) !== head.stateHash) {
            throw new CloudSyncIntegrityError('cloud head state does not match the listed versions');
        }
    }
    async applyOne(state, root, { remote, manifest }) {
        if (await this.repository.hasLocalVersion(remote.versionId)) {
            await this.repository.recordCloudHead(state.collectionId, remote);
            return 'known';
        }
        const local = await this.repository.localFile(state.collectionId, remote.fileId);
        let forked = false;
        if (local?.currentVersionId && local.currentVersionId !== remote.parentVersionId && !local.deleted &&
            !await this.repository.isCloudVersion(local.currentVersionId)) {
            // The local edit was never pushed and the remote did not build on it: keep a real copy of it first.
            await this.repository.forkLocalVersion({
                collectionId: state.collectionId,
                fileId: remote.fileId,
                versionId: local.currentVersionId,
                newFileId: randomUUID(),
                newVersionId: randomUUID(),
                path: conflictPath(local.path, this.deviceName, this.now()),
            });
            forked = true;
        }
        // Cloud briefly emitted one authenticated zero-byte chunk for empty files. It carries no
        // content, so canonicalize that legacy shape before materialization rather than downloading it.
        const materializedManifest = manifest.size === 0 && manifest.chunks.length === 1 && manifest.chunks[0][1] === 0
            ? { ...manifest, chunks: [] }
            : manifest;
        if (manifest.kind === 'folder') {
            if (!this.repository.applyRemoteFolderVersion)
                throw new CloudSyncIntegrityError('folder sync is unavailable');
            await this.repository.applyRemoteFolderVersion({ collectionId: state.collectionId, remote, manifest, content: null, remoteDeviceLabel: (remote.deviceId ?? 'cloud').slice(0, 8) });
            return forked ? 'forked' : 'applied';
        }
        const content = manifest.deleted ? null : await this.content.materialize(state.collectionId, state.keyVersion, root, materializedManifest);
        await this.repository.applyRemoteVersion({
            collectionId: state.collectionId,
            remote,
            manifest,
            content,
            remoteDeviceLabel: (remote.deviceId ?? 'cloud').slice(0, 8),
        });
        return forked ? 'forked' : 'applied';
    }
}
