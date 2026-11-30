// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * A non-persistent Electron session reserved for public web pages shown in the
 * chat artifact pane. Separate from the inline HTML preview partition so a
 * browsed site never shares cookies, storage or policy with chat previews.
 */
export const CHAT_PANE_WEB_PARTITION = 'sulla-chat-pane-web';
