// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BookmarkTool } from './common';

export class BookmarksAddWorker extends BookmarkTool {
  protected async _validatedCall(input: any) {
    const pinPatch = this.parsePinPatch(input);
    if (pinPatch.pinnedPosition !== undefined && pinPatch.pinned !== true) {
      throw new Error('pinnedPosition requires pinned to be true.');
    }
    const url = this.normalizeUrl(input.url);
    const folder = await this.resolveDestination(input);
    const existing = (await this.service().list()).find(record =>
      record.kind === 'bookmark' &&
      (record.parent_id ?? null) === folder.id &&
      record.url === url,
    );
    if (existing) {
      if (pinPatch.pinned !== undefined || pinPatch.pinnedPosition !== undefined) {
        const updated = await this.service().update(existing.id, pinPatch);

        return this.response({ created: false, bookmark: this.output(updated ?? existing) });
      }

      return this.response({ created: false, bookmark: this.output(existing) });
    }

    const bookmark = await this.service().create({
      kind:     'bookmark',
      url,
      title:    input.title,
      parentId: folder.id,
      ...pinPatch,
    });

    return this.response({ created: true, bookmark: this.output(bookmark) });
  }
}
