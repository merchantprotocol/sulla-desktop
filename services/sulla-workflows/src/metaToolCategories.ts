// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Registered category for bare tool names that workflows call without a `category/` prefix.
 * Mirrors the Desktop tool manifests (pkg/sulla-desktop/agent/tools/<category>/manifests.ts)
 * without importing their loaders. The category must match the registered one: the workflow
 * gateway mints the tool capability for `<category>/<tool>` from this URL, and Desktop verifies
 * it against the tool's registered category, so a wrong category fails with HTTP 403.
 */
export const META_TOOL_CATEGORIES: Readonly<Record<string, string>> = {
  upsert_conversation_keywords: 'observation',
  search_conversation_keywords: 'observation',
  search_conversation_logs: 'observation',
  exec: 'meta',
  exechost: 'meta',
  ask_user_question: 'meta',
  file_search: 'meta',
  read_file: 'meta',
  write_file: 'observation',
  recall_index_lookup: 'memory',
  recall_index_store: 'memory',
  recall_conversations: 'memory',
  browse_tools: 'meta',
  notify_user: 'notify',
};
