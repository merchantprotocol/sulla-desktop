// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationMessageRowView } from '../ConversationTimelineItems';

export interface ConversationMessageRowProps {
  row: ConversationMessageRowView;
  canReact?: boolean;
  /** Shows the `.tsum` summary / reply affordance. False inside an opened thread. */
  canThread?: boolean;
  canPin?: boolean;
  busy?: boolean;
}

export interface ConversationReactionToggle {
  messageId: string;
  emoji: string;
  add: boolean;
}

export interface ConversationPinToggle {
  messageId: string;
  pin: boolean;
}
