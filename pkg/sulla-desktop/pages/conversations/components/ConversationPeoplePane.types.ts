// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AvatarTone, PresenceClass } from '../ConversationScreenStore';

/** One `.prow` in the approved People view, from the organization directory. */
export interface ConversationPeopleRowView {
  id: string;
  name: string;
  initials: string;
  tone: AvatarTone;
  presenceClass: PresenceClass;
  status: string;
  role: string;
  /** The organization you share with them; shown as the "In" chip only when known. */
  contextInitials?: string;
  contextName?: string;
}

export interface ConversationPeoplePaneProps {
  people: readonly ConversationPeopleRowView[];
  /** The search box text (the screen store's query). */
  query: string;
  /** Subtitle under "People"; built from the real organization name. */
  subtitle: string;
}
