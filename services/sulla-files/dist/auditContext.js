// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { AsyncLocalStorage } from 'node:async_hooks';
import { AuditSessionRepository } from './Repositories/AuditSessionRepository.js';
export const auditContext = new AsyncLocalStorage();
/** Tag checked-out connections, not the pool: identities cannot leak between requests. */
export class PoolAuditContext {
    db;
    sessions;
    context;
    constructor(db, sessions = new AuditSessionRepository(), context = auditContext) {
        this.db = db;
        this.sessions = sessions;
        this.context = context;
    }
    install() {
        const db = this.db;
        const connect = db.connect.bind(db);
        db.connect = (async () => {
            const client = await connect();
            const context = this.context.getStore();
            try {
                await this.sessions.tag(client, { actor: context?.actor ?? 'sulla-files', requestId: context?.requestId ?? '', action: context?.action ?? '' });
            }
            catch (error) {
                client.release(error);
                throw error;
            }
            return client;
        });
        db.query = (async (...args) => {
            const client = await db.connect();
            try {
                return await client.query(...args);
            }
            finally {
                client.release();
            }
        });
    }
}
/** Delegating shim for index.ts. */
export function installAuditContext(db) {
    new PoolAuditContext(db).install();
}
