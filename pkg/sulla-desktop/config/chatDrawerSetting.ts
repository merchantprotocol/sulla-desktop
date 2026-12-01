// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** App-wide SullaSettingsModel key for the optional chat drawer preference. */
export const CHAT_DRAWER_SETTING_KEY = 'ui.chatDrawer.enabled';

/** Existing profiles without this preference keep the drawer disabled. */
export const DEFAULT_CHAT_DRAWER_ENABLED = false;

/** Main-process event used to keep already-open renderer windows in sync. */
export const CHAT_DRAWER_SETTING_CHANGED_EVENT = 'sulla:chat-drawer-setting-changed' as const;
