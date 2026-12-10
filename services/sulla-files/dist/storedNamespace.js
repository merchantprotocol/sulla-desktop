// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Delegating shims for callers outside the E5 S5 slice (app.ts, NativeSourceOperations.ts, NativePathOperationPublisher.ts,
// WatchedFileIngestor.ts, fileOperations.ts,
// cloudSync/repository.ts, CloudFolderCoverageRepository.ts). The logic lives in
// Services/StoredNamespaceGuard.ts and the SQL in Repositories/StoredNamespaceRepository.ts. Each
// call builds its guard from the passed-in client; nothing is held at module level.
import { StoredNamespaceGuard } from './Services/StoredNamespaceGuard.js';
import { StoredNamespaceRepository } from './Repositories/StoredNamespaceRepository.js';
export { StoredNamespaceConflict, StoredNamespaceGuard } from './Services/StoredNamespaceGuard.js';
export function storedParentPaths(path) {
    return StoredNamespaceGuard.parentPaths(path);
}
function guard() { return new StoredNamespaceGuard(new StoredNamespaceRepository()); }
export function lockStoredNamespace(client, collectionId, scopedPath) {
    return guard().lock(client, collectionId, scopedPath);
}
export function lockStoredNamespacePaths(client, collectionId, scopedPaths) {
    return guard().lockPaths(client, collectionId, scopedPaths);
}
export function assertStoredFilePath(client, collectionId, path, sameFileId) {
    return guard().assertFilePath(client, collectionId, path, sameFileId);
}
export function assertStoredFolderPath(client, collectionId, path) {
    return guard().assertFolderPath(client, collectionId, path);
}
export function ensureStoredFileParents(client, collectionId, filePath, actor) {
    return guard().ensureFileParents(client, collectionId, filePath, actor);
}
export function ensureStoredFolder(client, collectionId, folderPath, actor) {
    return guard().ensureFolder(client, collectionId, folderPath, actor);
}
