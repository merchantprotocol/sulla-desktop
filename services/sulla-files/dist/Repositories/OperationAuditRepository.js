// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Change-journal and audit-log rows written by receipt, Trash and folder operations. */
export class OperationAuditRepository {
    whoType(actor) { return actor.kind === 'capability' ? 'agent-or-device' : 'user'; }
    /** One journal row plus its database-operation audit row for a changed file. */
    async recordFileOperation(client, actor, file, op, operationId) {
        await client.query('INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,$4)', [file.collection_id, file.id, file.current_version_id, op]);
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [this.whoType(actor), actor.userId, actor.deviceId || null, file.id, file.current_version_id, 'database-operation-' + op, { operationId }]);
    }
    async journalRestore(client, collectionId, fileId, versionId) {
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'restore')", [collectionId, fileId, versionId]);
    }
    async journalDelete(client, collectionId, fileId, versionId) {
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'delete')", [collectionId, fileId, versionId]);
    }
    async createFolder(client, actor, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,action,details) VALUES('user',$1,'create-folder',$2)`, [actor.userId, details]);
    }
    async undoCreateFolder(client, actor, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,action,details) VALUES('user',$1,'undo-create-folder',$2)`, [actor.userId, details]);
    }
    async folderOperation(client, actor, details) {
        await client.query("INSERT INTO audit_log(who_type,who_id,action,details) VALUES('user',$1,'folder-operation',$2)", [actor.userId, details]);
    }
    async trashRestore(client, actor, fileId, versionId, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details)
      VALUES($1,$2,$3,$4,$5,'trash-restore',$6)`, [this.whoType(actor), actor.userId, actor.deviceId || null, fileId, versionId, details]);
    }
    async trash(client, actor, fileId, versionId, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details)
      VALUES($1,$2,$3,$4,$5,'trash',$6)`, [this.whoType(actor), actor.userId, actor.deviceId || null, fileId, versionId, details]);
    }
    async trashRestoreFolder(client, actor, details) {
        await client.query("INSERT INTO audit_log(who_type,who_id,device_or_run_id,action,details) VALUES($1,$2,$3,'trash-restore-folder',$4)", [this.whoType(actor), actor.userId, actor.deviceId || null, details]);
    }
    async folderDisposalPurge(client, actor, details) {
        return (await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,action,details) VALUES($1,$2,$3,'folder-disposal-purge',$4) RETURNING id`, [this.whoType(actor), actor.userId, actor.deviceId || null, details])).rows[0];
    }
}
