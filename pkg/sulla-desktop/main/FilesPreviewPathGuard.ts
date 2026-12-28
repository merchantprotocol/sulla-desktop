// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

/**
 * Decodes a preview URL path once and confines every resolved resource to either:
 * - the granted non-empty `rootFolder` subtree (Files App confinement), or
 * - the collection root when `rootFolder` is empty (`''`, normal HTML preview confinement).
 */
export class FilesPreviewPathGuard {
  resolve(rootFolder:string, encodedPath:string):string | null {
    let decoded:string;
    try { decoded = decodeURIComponent(encodedPath) } catch { return null }
    if (
      !decoded
      || decoded.includes('\0')
      || decoded.includes('\\')
      || decoded.startsWith('/')
      || decoded.endsWith('/')
      || /^[a-z][a-z\d+.-]*:/i.test(decoded)
    ) {
      return null;
    }
    // '' is the collection root: every relative path inside the collection is allowed.
    const root = rootFolder ? path.posix.normalize(rootFolder) : '';
    const joined = path.posix.normalize(path.posix.join(root || '.', decoded));
    if (path.posix.isAbsolute(joined) || joined.endsWith('/')) return null;
    if (!root) {
      return joined === '.' || joined === './' || joined === '..' || joined.startsWith('../') ? null : joined;
    }
    // Confine strictly beneath the granted folder subtree: "../sibling/x" and root itself must be refused.
    return joined.startsWith(`${ root }/`) ? joined : null;
  }
}
