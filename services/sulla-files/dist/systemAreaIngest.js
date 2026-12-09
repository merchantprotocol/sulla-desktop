// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Delegating shims for callers outside the E5 S5 slice (app.ts, indexing.ts, search.ts,
// recordingEnrichment.ts). The mirror is Services/SystemAreaMirror.ts and its SQL is
// Repositories/SystemAreaIngestRepository.ts; each call builds them from the passed-in pool.
import { TransactionRunner } from './FilesTransaction.js';
import { SystemAreaIngestRepository } from './Repositories/SystemAreaIngestRepository.js';
import { SystemAreaMirror } from './Services/SystemAreaMirror.js';
export { SystemAreaMirror } from './Services/SystemAreaMirror.js';
export const SKIP_SEARCH_INDEX_HEADER = SystemAreaMirror.skipSearchIndexHeader;
export const UNINDEXED_SYSTEM_AREAS = SystemAreaMirror.unindexedAreas;
export function isSystemArea(systemArea) { return SystemAreaMirror.isSystemArea(systemArea); }
export function shouldSkipSearchIndex(headerValue, systemArea) {
    return SystemAreaMirror.shouldSkipSearchIndex(headerValue, systemArea);
}
export function skipSearchIndexForVersion(client, fileId, versionId) {
    return new SystemAreaIngestRepository().skipSearchIndex(client, fileId, versionId);
}
export function mirrorSystemAreaFile(db, input, deps) {
    return new SystemAreaMirror(new TransactionRunner(db), new SystemAreaIngestRepository()).mirror(input, deps);
}
