// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { ChatTabBrowserActivityState } from '@pkg/shared/ChatTabActivity';

/** Maps live browser sessions into the separate activity dot shown on background chat tabs. */
export class InlineBrowserActivityMapper {
  activity(sessions: readonly InlineBrowserSessionSnapshot[]): ChatTabBrowserActivityState | undefined {
    if (sessions.some(session => session.status === 'needs_you')) return 'needs_you';
    if (sessions.some(session => session.status === 'error')) return 'error';
    if (sessions.some(session => session.status === 'loading' || session.status === 'acting')) return 'working';
    return undefined;
  }
}
