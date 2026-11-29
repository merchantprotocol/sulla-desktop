// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Marks compact table values so date/count cells stay on one line. */
export class ShortCellMarker {
  constructor(private readonly maxLength = 20) {}

  mark(root: ParentNode): void {
    root.querySelectorAll('th, td').forEach((cell) => {
      const length = cell.textContent?.trim().length ?? 0;
      cell.classList.toggle('short-value-cell', length > 0 && length <= this.maxLength);
    });
  }
}
