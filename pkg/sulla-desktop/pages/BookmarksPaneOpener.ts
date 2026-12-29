// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Idempotently reveal the Bookmarks pane without toggling an already-open pane closed. */
export class BookmarksPaneOpener {
  constructor(private readonly setOpen: (open: boolean) => void) {}

  open(): void {
    this.setOpen(true);
  }
}
