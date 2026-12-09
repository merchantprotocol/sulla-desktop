// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { DatabaseOperationServices } from './Services/DatabaseOperationServices.js';
export const folderOperationState = (db, collectionId, path, access) => DatabaseOperationServices.forPool(db).inspector.displayState(collectionId, path, access);
export const restoreTrashedFolder = (db, folderId, receiptId, expectedRevision, actor, access) => DatabaseOperationServices.forPool(db).folderTrash.restore(folderId, receiptId, expectedRevision, actor, access);
export const purgeTrashedFolder = (db, folderId, receiptId, expectedRevision, actor, access, input) => DatabaseOperationServices.forPool(db).folderTrash.purge(folderId, receiptId, expectedRevision, actor, access, input);
