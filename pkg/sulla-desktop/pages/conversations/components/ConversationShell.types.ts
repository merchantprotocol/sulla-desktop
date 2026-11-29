// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Layout modes from the approved .app, .noside, .forum and .wide mockup states. */
export type ConversationShellLayout = 'default' | 'noside' | 'forum' | 'wide';

export interface ConversationShellProps {
  layout?: ConversationShellLayout;
}
