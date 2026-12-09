// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { FilePreviewService } from './Services/FilePreviewService.js';
export { FilePreviewService } from './Services/FilePreviewService.js';
/** Delegating shim for app.ts; the app.ts split should inject one FilePreviewService instead. */
export function loadFileContent(db, config, store, fileId, versionId) {
    return new FilePreviewService(db, config, store).loadFileContent(fileId, versionId);
}
/** Delegating shim for app.ts. */
export function thumbnail(db, config, store, fileId, versionId) {
    return new FilePreviewService(db, config, store).thumbnail(fileId, versionId);
}
