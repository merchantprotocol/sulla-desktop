-- SPDX-License-Identifier: GPL-2.0-or-later
-- SULLA-NON-TRANSACTIONAL-INDEX: audit_log_item_action_idx
-- Supports item ownership predicates without reading or exposing vault contents.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_item_action_idx ON public.audit_log(item_id, action);
