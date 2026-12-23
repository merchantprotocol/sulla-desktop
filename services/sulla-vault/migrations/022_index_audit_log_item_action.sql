-- SPDX-License-Identifier: GPL-2.0-or-later
-- Supports item ownership predicates without reading or exposing vault contents.
CREATE INDEX IF NOT EXISTS audit_log_item_action_idx ON audit_log(item_id, action);
