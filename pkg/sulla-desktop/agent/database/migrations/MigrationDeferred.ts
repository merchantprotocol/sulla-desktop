// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Returned by a non-transactional migration's `up` when it could not finish
 * this start but the app can run without it (for example a lock it needs was
 * never free). DatabaseManager then skips the ledger row, so the migration
 * runs again on the next start, and boot continues.
 */
export class MigrationDeferred {
  constructor(readonly reason: string) {}
}
