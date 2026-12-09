// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Durable progress and provenance for resumable Postgres-to-Files package exports. */
export const up = `
  CREATE TABLE IF NOT EXISTS use_case_files_export_ledger (
    package_key TEXT PRIMARY KEY,
    artifact_hash TEXT NOT NULL,
    anchor_file_id UUID,
    anchor_version_id UUID,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((anchor_file_id IS NULL) = (anchor_version_id IS NULL))
  );
`;

// Additive by design: reverting code must not erase export provenance.
export const down = '';
