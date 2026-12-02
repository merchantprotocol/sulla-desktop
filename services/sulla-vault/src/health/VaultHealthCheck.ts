// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** What /healthz asks: resolves when the vault's database is healthy, rejects with the database error otherwise. */
export interface VaultHealthCheck {
  check(): Promise<void>;
}
