// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash } from 'node:crypto';
/** Fingerprint, hashing and failure rules every native leaf is verified with. */
export class NativeJournalIntegrity {
    static packed(value) { return { ...value, dev: String(value.dev), ino: String(value.ino) }; }
    static same(a, b) { return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs; }
    static failure() { return Object.assign(new Error('Native operation requires preserved-artifact reconciliation'), { status: 409, code: 'recovery-required' }); }
    static publishedIdentity(leaf) {
        const identity = leaf.published ?? leaf.before;
        if (!identity)
            throw NativeJournalIntegrity.failure();
        return identity;
    }
    static canonical(value) {
        return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    }
    static emptySignature() { return createHash('sha256').update(NativeJournalIntegrity.canonical({ files: [], directories: [] })).digest('hex'); }
    /** The pinned file still has the recorded identity and exactly the recorded content. */
    static async verify(pinned, hash, expected) {
        if (expected && !NativeJournalIntegrity.same(NativeJournalIntegrity.packed(pinned.fingerprint), expected))
            throw NativeJournalIntegrity.failure();
        const digest = createHash('sha256');
        for await (const chunk of pinned.createReadStream())
            digest.update(chunk);
        if (digest.digest('hex') !== hash)
            throw NativeJournalIntegrity.failure();
        await pinned.assertUnchanged();
    }
    static fingerprint(value) {
        return { dev: BigInt(value.dev), ino: BigInt(value.ino), size: value.size, mtimeMs: value.mtimeMs };
    }
}
