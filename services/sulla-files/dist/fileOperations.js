// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { StoredFileCopier, StoredFileOperationService } from './Services/StoredFileOperationService.js';
import { TransactionRunner } from './FilesTransaction.js';
export { FileOperationConflict } from './Services/StoredFileOperationService.js';
/** Copy inside the caller's open transaction; never starts its own. */
export const copyLockedFile = (client, source, targetPath, actor) => new StoredFileCopier().copy(client, source, targetPath, actor);
export const applyDatabaseFileOperations = (db, action, sources, actor, folderMoves = []) => new StoredFileOperationService(new TransactionRunner(db)).apply(action, sources, actor, folderMoves);
