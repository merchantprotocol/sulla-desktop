// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Owns the SQL control statements that define a transaction boundary. */
export class FilesTransactionAbortedError extends Error {
    code = 'FILES_TRANSACTION_ABORTED';
    constructor() {
        super('Files transaction was rolled back by PostgreSQL instead of committed');
        this.name = 'FilesTransactionAbortedError';
    }
}
export class TransactionControlRepository {
    begin(client) { return client.query('BEGIN'); }
    async commit(client) {
        const result = await client.query('COMMIT');
        if (result.command === 'ROLLBACK')
            throw new FilesTransactionAbortedError();
        return result;
    }
    rollback(client) { return client.query('ROLLBACK'); }
    /** Derived, reconstructible state only: acknowledge the commit before its WAL flush. */
    useAsynchronousCommit(client) { return client.query('SET LOCAL synchronous_commit = off'); }
}
