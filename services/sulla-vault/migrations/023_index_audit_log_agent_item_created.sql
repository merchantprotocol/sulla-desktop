-- SPDX-License-Identifier: GPL-2.0-or-later
-- SULLA-NON-TRANSACTIONAL-INDEX: audit_log_agent_item_created_idx
-- Item listings check "was this item created by an agent?" with
-- EXISTS (... item_id = items.id AND action = 'agent_vault_item_created').
-- Only a few hundred audit rows carry that action, while audit_log holds millions
-- of other rows. This tiny partial index keeps those lookups off the large
-- audit_log heap and index pages, and ordinary audit inserts never touch it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_agent_item_created_idx
  ON public.audit_log(item_id) WHERE action = 'agent_vault_item_created';
