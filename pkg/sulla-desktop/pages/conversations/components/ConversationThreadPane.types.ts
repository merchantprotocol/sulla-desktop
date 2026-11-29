// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationTimelineItem } from '../ConversationTimelineItems';
import type { ConversationComposerProps } from './ConversationComposer.types';

/**
 * An opened thread. The mockup has no opened-thread layout, so this is built only from its
 * primitives: a `.side` panel, `.msg` rows and a `.composer` (flagged as a design gap).
 */
export interface ConversationThreadPaneProps {
  channelName: string;
  /** Root first, then replies, as built by ConversationChannelTimelineItems. */
  items: readonly ConversationTimelineItem[];
  composer: ConversationComposerProps;
  canReact?: boolean;
  canPin?: boolean;
  busyMessageIds?: ReadonlySet<string>;
  loading?: boolean;
  loadingOlder?: boolean;
  hasMore?: boolean;
  loadError?: string | null;
  pageError?: string | null;
  /** Replying needs the threads capability and a channel the viewer may post in. */
  canReply?: boolean;
}
