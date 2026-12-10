// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { basename, posix } from 'node:path';
import { decryptChunk } from '../crypto.js';
import { FileContentStreamer, parseByteRange } from '../fileStream.js';
import { LikePattern } from '../LikePattern.js';
/** Resolves a public share to the bytes it exposes: a folder's JSON listing or one file's content. */
export class ShareContentReader {
    db;
    config;
    store;
    links;
    streamer;
    /** The active share already authorizes its target; do not reapply the path-based share refusal. */
    allowLinkedFile = async (_db, _file) => { };
    constructor(db, config, store, links) {
        this.db = db;
        this.config = config;
        this.store = store;
        this.links = links;
        this.streamer = new FileContentStreamer(db, config, store, undefined, undefined, this.allowLinkedFile);
    }
    async stream(id, requestedPath, rangeHeader, signal) {
        const share = await this.links.findActive(id);
        if (!share)
            throw Object.assign(new Error('share not found or inactive'), { status: 404 });
        if (share.target_type === 'folder' && !requestedPath) {
            const listing = await this.read(id, requestedPath, false, this.db);
            const range = parseByteRange(rangeHeader, listing.bytes.length);
            const bytes = range ? listing.bytes.subarray(range.start, range.end + 1) : listing.bytes;
            async function* body() { signal.throwIfAborted(); if (bytes.length)
                yield bytes; }
            return { body: body(), mime: listing.mime, name: listing.name, status: range ? 206 : 200, contentLength: bytes.length,
                contentRange: range ? `bytes ${range.start}-${range.end}/${listing.bytes.length}` : undefined };
        }
        let file;
        if (share.target_type === 'file')
            file = await this.links.findLiveFile(this.db, share.file_id);
        else {
            const relative = posix.normalize(requestedPath.replace(/^\/+/, ''));
            if (!relative || relative === '..' || relative.startsWith('../'))
                throw Object.assign(new Error('invalid shared path'), { status: 400 });
            file = await this.links.findLiveFileAt(this.db, share.collection_id, `${share.folder_path}/${relative}`);
        }
        if (!file)
            throw Object.assign(new Error('shared file not found'), { status: 404 });
        if (!file.current_version_id)
            throw Object.assign(new Error('shared file has no version'), { status: 404 });
        const stream = await this.streamer.stream(file.id, file.current_version_id, rangeHeader, signal);
        if (!stream)
            throw Object.assign(new Error('shared file has no readable version'), { status: 404 });
        return { body: stream.body, mime: stream.mime, name: basename(stream.path), status: stream.range ? 206 : 200,
            contentLength: stream.contentLength, contentRange: stream.range ? `bytes ${stream.range.start}-${stream.range.end}/${stream.size}` : undefined };
    }
    async read(id, requestedPath, allowPendingPublication, queryable) {
        const share = await this.links.findReadable(queryable, id, allowPendingPublication);
        if (!share)
            throw Object.assign(new Error('share not found or inactive'), { status: 404 });
        if (share.target_type === 'folder' && !requestedPath) {
            const prefix = `${share.folder_path}/`;
            const files = (await this.links.folderFiles(queryable, share.collection_id, LikePattern.prefix(prefix)))
                .map(row => ({ ...row, path: row.path.slice(prefix.length) }));
            return { bytes: Buffer.from(JSON.stringify({ name: share.display_name, files })), mime: 'application/json', name: `${share.display_name}.json` };
        }
        let file;
        if (share.target_type === 'file')
            file = await this.links.findLiveFile(queryable, share.file_id);
        else {
            const relative = posix.normalize(requestedPath.replace(/^\/+/, ''));
            if (!relative || relative === '..' || relative.startsWith('../'))
                throw Object.assign(new Error('invalid shared path'), { status: 400 });
            const full = `${share.folder_path}/${relative}`;
            file = await this.links.findLiveFileAt(queryable, share.collection_id, full);
        }
        if (!file)
            throw Object.assign(new Error('shared file not found'), { status: 404 });
        if (!file.current_version_id)
            throw Object.assign(new Error('shared file has no version'), { status: 404 });
        const version = await this.links.readableVersion(queryable, file.current_version_id);
        if (!version)
            throw Object.assign(new Error('shared file has no readable version'), { status: 404 });
        const key = (await this.config.keyring.keys(version.chunk_collection_id, queryable)).data;
        const chunks = [];
        for (const chunkId of version.chunk_ids)
            chunks.push(await decryptChunk(await this.store.get(version.chunk_collection_id, chunkId), key, chunkId));
        return { bytes: Buffer.concat(chunks), mime: file.mime, name: basename(file.path) };
    }
}
