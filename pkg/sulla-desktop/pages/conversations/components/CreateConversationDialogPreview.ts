// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Builds the text shown in the create dialogs' Preview column from the live draft. */
export class CreateConversationDialogPreview {
  /** The draft name, or the field's placeholder while the name is still empty (as the approved mockup does). */
  displayName(draftName: string, placeholder: string): string {
    const name = draftName.trim();
    return name || placeholder;
  }

  /** Up to two initials, one per word, keeping emoji and other astral characters whole. */
  initials(name: string): string {
    return name
      .split(/\s+/)
      .filter((word) => word.length > 0)
      .map((word) => Array.from(word)[0] ?? '')
      .slice(0, 2)
      .join('')
      .toUpperCase();
  }
}
