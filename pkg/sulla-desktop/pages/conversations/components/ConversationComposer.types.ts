// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationMentionCandidate } from '../ConversationComposerEditor';

export type { ConversationMentionCandidate } from '../ConversationComposerEditor';

/**
 * The mockup's `.composer`. The parent owns the draft (ConversationChannelComposer keeps one per
 * channel); this component reports edits through `update:value` and a send through `submit`.
 */
export interface ConversationComposerProps {
  value: string;
  placeholder: string;
  /** Agent-to-agent channels show the mockup's `.as` line and the shorter hint. */
  agentChannel?: boolean;
  /** When set, the composer is the mockup's `.composer.locked` with this line instead of a textarea. */
  lockedReason?: string | null;
  /** A real action beside the locked line (e.g. "Join server"); emitted as `locked-action`. */
  lockedAction?: string | null;
  disabled?: boolean;
  sending?: boolean;
  sendError?: string | null;
  mentionCandidates?: readonly ConversationMentionCandidate[];
  /**
   * The mockup's `@ Agent` picker and "Only agents you @mention act on it" line. Cloud drops agent mention
   * tokens from human posts today, so this stays false (no dead control) until that contract exists.
   */
  agentMentionsAvailable?: boolean;
  /** No upload contract exists yet, so the attach button stays hidden unless this is true. */
  attachmentsAvailable?: boolean;
}
