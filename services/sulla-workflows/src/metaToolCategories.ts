// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * @deprecated Compatibility shim only. Workflow tool targets are resolved by
 * WorkflowToolTargetResolver (CanonicalToolTargetResolver + the generated
 * catalog index), which covers every registered tool instead of this short
 * hand-kept list. Nothing in sulla-workflows reads this map any more; it stays
 * exported so existing importers keep compiling. Do not add entries.
 */
export const META_TOOL_CATEGORIES: Readonly<Record<string, string>> = Object.freeze({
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
});
