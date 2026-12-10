// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import * as Automerge from '@automerge/automerge';
import { loadTextDocument, saveTextDocument, textDocumentHeads } from '../automergeText.js';
/** Loads and saves a file's Automerge text document (moved from app.ts saveAutomergeVersion/currentAutomergeDocument). */
export class AutomergeTextStore {
    documents;
    constructor(documents) {
        this.documents = documents;
    }
    async save(client, fileId, versionId, document) {
        const bytes = saveTextDocument(document), heads = textDocumentHeads(document);
        await this.documents.saveVersion(client, fileId, versionId, bytes, JSON.stringify(heads));
        // Saving touches only this version row. Scanning every snapshot here made
        // write latency and native Automerge allocations grow with file history.
        // Historical payloads are trimmed by the bounded background retention job;
        // their heads remain available for stale-base merges.
    }
    async current(queryable, fileId, versionId, expectedText) {
        const version = await this.documents.versionHeads(queryable, versionId, fileId);
        if (!version)
            return;
        const stored = await this.documents.currentDocument(queryable, fileId);
        const legacy = !stored && await this.documents.legacyVersionDocument(queryable, versionId, fileId);
        if (!stored && !legacy)
            return;
        const backing = stored || legacy;
        if (!backing)
            return;
        const document = loadTextDocument(backing.document);
        const heads = Array.isArray(version.heads) ? version.heads : JSON.parse(version.heads);
        if (!Automerge.hasHeads(document, heads))
            return;
        const snapshot = Automerge.view(document, heads);
        return snapshot.text === expectedText ? Automerge.clone(snapshot) : undefined;
    }
}
