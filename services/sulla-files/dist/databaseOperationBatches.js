// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { DatabaseBatchRequestParser } from './Services/DatabaseBatchRequestParser.js';
import { DatabaseOperationServices } from './Services/DatabaseOperationServices.js';
export const parseDatabaseBatch = (value) => new DatabaseBatchRequestParser().parse(value);
export const databaseOperationCapabilities = (db, collectionId, access) => DatabaseOperationServices.forPool(db).batches.capabilities(collectionId, access);
export const submitDatabaseBatch = (db, input, actor, access) => DatabaseOperationServices.forPool(db).batches.submit(input, actor, access);
export const getDatabaseBatch = (db, id, actor, access) => DatabaseOperationServices.forPool(db).batches.get(id, actor, access);
export const runDatabaseBatch = (db, id, actor, access) => DatabaseOperationServices.forPool(db).batches.run(id, actor, access);
export const controlDatabaseBatch = (db, id, action, body, actor, access) => DatabaseOperationServices.forPool(db).batches.control(id, action, body, actor, access);
