// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Additive outbox for consumed inputs whose independent source ack is pending. */
export const up = `
  CREATE TABLE IF NOT EXISTS agent_consumed_inputs (
    input_id TEXT PRIMARY KEY,
    consumed_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

export const down = `DROP TABLE IF EXISTS agent_consumed_inputs;`;
