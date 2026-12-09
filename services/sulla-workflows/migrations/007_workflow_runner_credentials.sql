-- SPDX-License-Identifier: GPL-2.0-or-later
ALTER TABLE workflow_run_tokens
  DROP COLUMN IF EXISTS allowed_tools,
  DROP COLUMN IF EXISTS expires_at;
