// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationTimelineItem } from '../ConversationTimelineItems';
import type { ConversationChannelKind } from './ConversationChannelPane.types';

/** The mockup's empty-channel `.welcome` block; shown once the start of history is loaded. */
export interface ConversationTimelineWelcome {
  channelName: string;
  channelKind: ConversationChannelKind;
  isPrivate: boolean;
  serverName: string;
}

export interface ConversationTimelineProps {
  items: readonly ConversationTimelineItem[];
  /** Null for direct messages, which have no welcome block in the mockup. */
  welcome?: ConversationTimelineWelcome | null;
  /** Which row interactions the deployment supports (ConversationChannelCapabilities + role). */
  canReact?: boolean;
  canThread?: boolean;
  canPin?: boolean;
  busyMessageIds?: ReadonlySet<string>;
  loading?: boolean;
  loadingOlder?: boolean;
  hasMore?: boolean;
  historyError?: string | null;
  pageError?: string | null;
}
