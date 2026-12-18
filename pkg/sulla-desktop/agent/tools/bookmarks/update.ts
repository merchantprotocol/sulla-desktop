// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BookmarkTool } from './common';

export class BookmarksUpdateWorker extends BookmarkTool {
  protected async _validatedCall(input: any) {
    const pinPatch = this.parsePinPatch(input);
    if (input.title === undefined && input.url === undefined && pinPatch.pinned === undefined && pinPatch.pinnedPosition === undefined) {
      throw new Error('Provide title, url, pinned, or pinnedPosition.');
    }
    const updated = await this.service().update(input.id, {
      title: input.title,
      url:   input.url,
      ...pinPatch,
    });
    if (!updated) throw new Error(`Bookmark "${ input.id }" was not found.`);

    return this.response(this.output(updated));
  }
}
