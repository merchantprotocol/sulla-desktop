// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** File identity (dev/ino) plus content stamp (size/mtime), as stored in journal JSON. */
export class OperationFingerprint {
    static serialize(value) {
        return { dev: value.dev.toString(), ino: value.ino.toString(), size: value.size, mtimeMs: value.mtimeMs };
    }
    static deserialize(value) {
        if (!/^\d+$/.test(value.dev) || !/^\d+$/.test(value.ino) || !Number.isSafeInteger(value.size) || !Number.isSafeInteger(value.mtimeMs)) {
            throw new Error('Path operation publication receipt has an invalid fingerprint');
        }
        return { dev: BigInt(value.dev), ino: BigInt(value.ino), size: value.size, mtimeMs: value.mtimeMs };
    }
    static sameIdentity(left, right) {
        return left.dev === right.dev && left.ino === right.ino;
    }
    static same(left, right) {
        return OperationFingerprint.sameIdentity(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs;
    }
}
