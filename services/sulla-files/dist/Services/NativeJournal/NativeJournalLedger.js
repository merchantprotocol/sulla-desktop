// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Persists journal plans and custody rows, and captures the committed database state a plan must reproduce. */
export class NativeJournalLedger {
    deps;
    constructor(deps) {
        this.deps = deps;
    }
    async save(id, plan) {
        await this.deps.rows.savePlan(this.deps.db, id, plan);
    }
    async watch(client, root, fileId, path, hash, fp) {
        await this.deps.rows.watch(client, root.collectionId, path, fileId, hash, fp.size, fp.mtimeMs, root.id);
    }
    async capture(client, receipt) {
        const folderPlan = receipt.folder_plan?.source ? receipt.folder_plan : null;
        const records = folderPlan ? [...folderPlan.children, ...(folderPlan.displaced?.children ?? [])] : [{ before: receipt.before_state, after: receipt.after_state },
            { before: receipt.displaced_before, after: receipt.displaced_after }];
        const fileIds = [...new Set(records.flatMap((r) => [r.before?.fileId, r.after?.fileId]).filter(Boolean))].sort();
        const folderIds = [...new Set((folderPlan ? [...folderPlan.folders, ...(folderPlan.displaced?.folders ?? [])] : [{ after: receipt.after_state }]).flatMap((r) => [r.before?.folderId, r.after?.folderId]).filter(Boolean))].sort();
        return this.captureIds(client, fileIds, folderIds);
    }
    async captureIds(client, fileIds, folderIds) {
        const { files, folders, watched } = await this.deps.rows.capture(client, fileIds, folderIds);
        return { fileIds, folderIds, files, folders, watched };
    }
    /** The stored committed state without its grants, as `verify*Committed` compares it. */
    static expected(stored) {
        return stored ? Object.fromEntries(Object.entries(stored).filter(([key]) => key !== 'grants')) : stored;
    }
}
