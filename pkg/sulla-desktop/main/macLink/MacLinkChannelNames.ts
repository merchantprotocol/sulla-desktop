// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkChannel } from './MacLinkContract';

/** Explicit request/reply streams keep one-way grants directional. */
export const MAC_LINK_CHAT_REPLY_CHANNEL: LinkChannel = 'chat.reply';
export const MAC_LINK_JOBS_REPLY_CHANNEL: LinkChannel = 'jobs.reply';
