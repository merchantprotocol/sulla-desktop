// Sulla Desktop · https://sulladesktop.com.
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
export class ListingPage {
    limit;
    after;
    static defaultSize = 250;
    static maxSize = 500;
    static legacyMaxRows = 20_000;
    static isRequested(limitValue, cursorValue) { return limitValue !== undefined || cursorValue !== undefined; }
    constructor(limit, after) {
        this.limit = limit;
        this.after = after;
    }
    static parse(limitValue, cursorValue) {
        const requested = Number(limitValue ?? ListingPage.defaultSize);
        const limit = Number.isSafeInteger(requested) ? Math.min(ListingPage.maxSize, Math.max(1, requested)) : ListingPage.defaultSize;
        const cursor = typeof cursorValue === 'string' ? cursorValue : '';
        let after = '';
        if (cursor) {
            try {
                after = Buffer.from(cursor, 'base64url').toString('utf8');
            }
            catch {
                throw new Error('invalid listing cursor');
            }
            if (!after || Buffer.from(after, 'utf8').toString('base64url') !== cursor)
                throw new Error('invalid listing cursor');
        }
        return new ListingPage(limit, after);
    }
    apply(response, hasMore, lastKey) {
        response.setHeader('X-Has-More', String(hasMore));
        if (hasMore && lastKey)
            response.setHeader('X-Next-Cursor', Buffer.from(lastKey, 'utf8').toString('base64url'));
    }
}
