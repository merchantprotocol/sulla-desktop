// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Crash-visible cross-process lease rows for the versioned provider CLI cache. */
export const up = `
  CREATE TABLE IF NOT EXISTS provider_cli_cache_leases (
    lease_id UUID PRIMARY KEY,
    lease_mode TEXT NOT NULL CHECK (lease_mode IN ('shared', 'exclusive'))
  );
`;

export const down = `DROP TABLE IF EXISTS provider_cli_cache_leases;`;
