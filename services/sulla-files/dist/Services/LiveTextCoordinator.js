// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import * as Automerge from '@automerge/automerge';
import { newTextDocument, saveTextDocument, textDocumentHeads, utf8Text } from '../automergeText.js';
import { HttpError } from '../Http/HttpError.js';
import { LiveTextSessions } from '../liveText.js';
import { loadFileContent } from '../preview.js';
import { lockStoredNamespace } from '../storedNamespace.js';
class LiveBaseChanged extends HttpError {
    constructor() { super(409, 'Files content was replaced; reopen the live editor'); }
}
/**
 * Live text sessions and their authorized writers (moved from app.ts). A session's document is
 * persisted by flush(): merging, reading and encrypting run outside any transaction, which only
 * re-checks the version and the stored document under the path lock and records the result.
 */
export class LiveTextCoordinator {
    db;
    config;
    store;
    access;
    transactions;
    versions;
    documents;
    texts;
    audit;
    writers = new Map();
    sessions = new LiveTextSessions(2_000, id => this.writers.delete(id));
    constructor(db, config, store, access, transactions, versions, documents, texts, audit) {
        this.db = db;
        this.config = config;
        this.store = store;
        this.access = access;
        this.transactions = transactions;
        this.versions = versions;
        this.documents = documents;
        this.texts = texts;
        this.audit = audit;
    }
    /** The writer whose rights a later flush re-checks. */
    authorize(fileId, request) { this.writers.set(fileId, request); }
    /** Hands a saved document to an active live session, attributing it to this writer. */
    adopt = (request, fileId, document) => {
        if (!this.sessions.has(fileId))
            return;
        this.writers.set(fileId, request);
        const actor = this.access.identity(request);
        this.sessions.adopt(fileId, document, { name: actor.agentId ?? actor.jobId ?? actor.userId, kind: actor.agentId || actor.jobId ? 'agent' : 'user' });
    };
    owner(request) { const a = this.access.identity(request); return JSON.stringify([a.userId, a.deviceId, a.agentId, a.jobId]); }
    async peer(request, right = 'view') {
        const file = await this.access.requireFile(request, request.params.id, right);
        await this.access.visibleVersion(request, file, file.current_version_id);
        this.sessions.peer(file.id, request.params.peerId, this.owner(request));
        return file;
    }
    /** Opens the session for a file: load and build the document first; the transaction only re-checks the version and saves it. */
    async open(request, file) {
        const loaded = await loadFileContent(this.db, this.config, this.store, file.id, file.current_version_id);
        const text = loaded && utf8Text(loaded.buffer);
        if (typeof text !== 'string' || loaded.buffer.length > 8 * 1024 * 1024)
            throw new HttpError(415, 'Live editing requires UTF-8 text up to 8 MiB');
        const stamp = await this.documents.latest(file.id);
        const saved = await this.texts.current(this.db, file.id, file.current_version_id, text);
        if (saved && this.sessions.compatible(file.id, saved))
            return;
        const document = saved ?? newTextDocument(text);
        await this.transactions.run('live-open', async (client) => {
            await lockStoredNamespace(client, file.collection_id, file.path);
            await this.documents.lockFile(client, file.id);
            const current = await this.access.requireFile(request, file.id, 'view', client);
            if (current.current_version_id !== file.current_version_id || current.path !== file.path || current.collection_id !== file.collection_id || await this.documents.stamp(client, file.id) !== stamp?.stamp)
                throw new HttpError(409, 'Files changed concurrently or are busy; retry');
            await this.texts.save(client, file.id, file.current_version_id, document);
        });
        // A competing opener may have already installed the new durable lineage.
        if (this.sessions.compatible(file.id, document))
            return;
        this.sessions.invalidate(file.id, 'Files content was replaced. Preserve unsaved edits and reopen the document.');
        this.sessions.open(file.id, document, snapshot => this.flush(file.id, snapshot, Automerge.getHeads(document)));
    }
    /** A conflicting editor must not block reading the currently committed file. */
    async flushForRead(fileId) {
        try {
            await this.sessions.flush(fileId);
        }
        catch (error) {
            if (!(error instanceof LiveBaseChanged))
                throw error;
        }
    }
    /** Persists a live document. A concurrent writer in between makes the snapshot stale: redo (bounded). */
    async flush(fileId, snapshot, anchor) {
        const request = this.writers.get(fileId);
        if (!request)
            throw new HttpError(403, 'No authorized live writer');
        const actor = this.access.identity(request);
        for (let attempt = 1;; attempt++) {
            const current = await this.access.requireFile(request, fileId, 'edit');
            const latest = await this.documents.latest(fileId);
            const existing = await loadFileContent(this.db, this.config, this.store, fileId, current.current_version_id);
            const currentText = existing && utf8Text(existing.buffer);
            const backing = typeof currentText === 'string' ? await this.texts.current(this.db, fileId, current.current_version_id, currentText) : undefined;
            if (!backing || !Automerge.hasHeads(backing, anchor))
                throw new LiveBaseChanged();
            snapshot = Automerge.merge(Automerge.clone(snapshot), backing);
            const bytes = Buffer.from(snapshot.text);
            const changed = !existing?.buffer.equals(bytes);
            const staged = changed ? await this.versions.stage(current.collection_id, bytes) : undefined;
            const outcome = await this.transactions.run('live-flush', async (tx) => {
                await lockStoredNamespace(tx, current.collection_id, current.path);
                await this.documents.lockFile(tx, fileId);
                const locked = await this.access.requireFile(request, fileId, 'edit', tx);
                const stamp = await this.documents.stamp(tx, fileId);
                if (locked.current_version_id !== current.current_version_id || locked.path !== current.path || locked.collection_id !== current.collection_id || stamp !== latest?.stamp)
                    return undefined;
                if (!changed) {
                    await this.documents.replaceDocument(tx, fileId, saveTextDocument(snapshot), JSON.stringify(textDocumentHeads(snapshot)));
                    return {};
                }
                const result = await this.versions.insert(tx, { collectionId: current.collection_id, fileId: current.id, path: current.path, mime: current.mime, bytes, staged: staged, actor, message: 'Live document edit', baseVersionId: current.current_version_id });
                await this.texts.save(tx, current.id, result.current_version_id, snapshot);
                await this.audit.record(request, 'live-edit', result, { versionId: result.current_version_id }, tx);
                return { result };
            });
            if (outcome)
                return;
            if (attempt >= 4)
                throw new HttpError(409, 'Files changed concurrently or are busy; retry');
        }
    }
}
