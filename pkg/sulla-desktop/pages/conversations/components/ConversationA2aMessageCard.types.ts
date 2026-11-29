// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerA2aCardViewModel } from '../ConversationServerA2aCardAdapter';
import type { ConversationMessageRowView } from '../ConversationTimelineItems';

/** The mockup's `.a2a-wrap` card: sender person + agent + device → recipient agent, body, footer. */
export interface ConversationA2aMessageCardProps {
  card: ConversationServerA2aCardViewModel;
  row: ConversationMessageRowView;
  /** Reply opens the message's thread, so it shows only where threads are supported. */
  canReply?: boolean;
  busy?: boolean;
}
