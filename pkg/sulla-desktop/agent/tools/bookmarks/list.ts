// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BookmarkTool, type BookmarkOutput } from './common';

import type { BookmarkRecord } from '../../database/models/BrowserBookmarkModel';

export class BookmarksListWorker extends BookmarkTool {
  protected async _validatedCall(input: any) {
    const all = await this.service().list();
    const folderId = typeof input.folderId === 'string' && input.folderId.trim() ? input.folderId.trim() : null;
    if (folderId) this.findFolder(all, folderId);

    if (input.pinnedOnly === true) {
      let candidates = all;
      if (folderId) {
        const folderIds = new Set<string>([folderId]);
        let added = true;
        while (added) {
          added = false;
          for (const record of all) {
            if (record.kind === 'folder' && record.parent_id && folderIds.has(record.parent_id) && !folderIds.has(record.id)) {
              folderIds.add(record.id);
              added = true;
            }
          }
        }
        candidates = all.filter(record => record.parent_id !== null && folderIds.has(record.parent_id));
      }

      const pinned = this.sortPinned(
        candidates.filter(record => record.kind === 'bookmark' && record.pinned === true),
      );

      return this.response(pinned.map(record => this.output(record)));
    }

    const childrenOf = (parentId: string | null): BookmarkRecord[] => all
      .filter(record => (record.parent_id ?? null) === parentId)
      .sort((a, b) => a.position - b.position || String(a.created_at).localeCompare(String(b.created_at)));

    if (input.format === 'flat') {
      return this.response(childrenOf(folderId).map(record => this.output(record)));
    }

    const build = (parentId: string | null): BookmarkOutput[] => childrenOf(parentId).map((record) => {
      const item = this.output(record);
      if (record.kind === 'folder') item.children = build(record.id);

      return item;
    });

    return this.response(build(folderId));
  }
}
