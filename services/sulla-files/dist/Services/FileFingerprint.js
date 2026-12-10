// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Inode identity and content fingerprint comparisons for pinned Files entries. */
export class FileFingerprints {
    static from(stats) {
        const size = Number(stats.size);
        const mtimeMs = Number(stats.mtimeMs);
        if (!Number.isSafeInteger(size) || !Number.isSafeInteger(mtimeMs))
            throw new Error('File metadata exceeds safe bounds');
        return { dev: stats.dev, ino: stats.ino, size, mtimeMs };
    }
    static sameIdentity(left, right) { return left.dev === right.dev && left.ino === right.ino; }
    static sameFingerprint(left, right) {
        return FileFingerprints.sameIdentity(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs;
    }
}
