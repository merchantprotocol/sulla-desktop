// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const up = `ALTER TABLE agent_task_waits ADD COLUMN IF NOT EXISTS decision_timer JSONB;`;
export const down = `ALTER TABLE agent_task_waits DROP COLUMN IF EXISTS decision_timer;`;
