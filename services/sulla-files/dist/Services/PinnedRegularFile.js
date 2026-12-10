// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { FileFingerprints } from './FileFingerprint.js';
export class PinnedRegularFile {
    relativePath;
    fingerprint;
    handle;
    constructor(relativePath, fingerprint, handle) {
        this.relativePath = relativePath;
        this.fingerprint = fingerprint;
        this.handle = handle;
    }
    createReadStream(highWaterMark = 4 * 1024 * 1024) {
        return this.handle.createReadStream({ autoClose: false, highWaterMark, start: 0 });
    }
    async assertUnchanged() {
        const current = FileFingerprints.from(await this.handle.stat({ bigint: true }));
        if (!FileFingerprints.sameFingerprint(current, this.fingerprint))
            throw new Error('Pinned file changed during operation');
    }
    async close() { await this.handle.close(); }
}
