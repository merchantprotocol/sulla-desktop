// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SubAgentConversationTarget {
  agentId:        string;
  label:          string;
  conversationId: string;
}

export type OpenSubAgentConversation = (target: SubAgentConversationTarget) => void;
