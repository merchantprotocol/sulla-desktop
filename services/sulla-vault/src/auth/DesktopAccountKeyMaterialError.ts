// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The desktop account bootstrap is missing key material; reported as VAULT_START_KEY_MATERIAL, not a database failure. */
export class DesktopAccountKeyMaterialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DesktopAccountKeyMaterialError';
  }
}
