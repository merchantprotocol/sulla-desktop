// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * "Run sandboxed": an agent definition opts out of the shared repo workspace
 * and keeps its own private container (today's per-agent behavior). The shared
 * workspace is the default, so every existing and new row starts as false.
 */
export const up = `
  ALTER TABLE agent_definitions
    ADD COLUMN IF NOT EXISTS run_sandboxed BOOLEAN NOT NULL DEFAULT FALSE;
`;

export const down = `
  ALTER TABLE agent_definitions DROP COLUMN IF EXISTS run_sandboxed;
`;
