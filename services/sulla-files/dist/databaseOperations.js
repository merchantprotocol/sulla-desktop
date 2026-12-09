// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { DatabaseOperationServices } from './Services/DatabaseOperationServices.js';
export { folderGrantMigration } from './Services/DatabaseOperationTypes.js';
export const restoreTrashedFile = (db, fileId, actor, access, request = {}) => DatabaseOperationServices.forPool(db).trash.restoreFile(fileId, actor, access, request);
export const trashFileWithoutReceipt = (db, fileId, actor, access) => DatabaseOperationServices.forPool(db).trash.trashWithoutReceipt(fileId, actor, access);
