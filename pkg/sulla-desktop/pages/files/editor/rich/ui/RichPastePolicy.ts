// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Limits clipboard imports to literal plain text; HTML/RTF never become editor nodes. */
export class RichPastePolicy {
  textFrom(clipboard:Pick<DataTransfer,'getData'>|null):string{
    return clipboard?.getData('text/plain')??'';
  }
}
