/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { ChatDrawerState } from '@pkg/pages/chat/services/ChatDrawerState';

describe('ChatDrawerState per-chat open state', () => {
  it('opens and closes independently for each chat, with Files toggling its tab', () => {
    // risk: the drawer button must work for new chats without an opt-in setting.
    const drawer = new ChatDrawerState();

    expect(drawer.visible.value).toBe(false);
    drawer.toggle();
    expect(drawer.visible.value).toBe(true);
    expect(drawer.tab.value).toBe('sulla');

    drawer.selectTab('for-you');
    expect(drawer.tab.value).toBe('for-you');
    expect(drawer.toggleFiles()).toBe(true);
    expect(drawer.visible.value).toBe(true);
    expect(drawer.tab.value).toBe('files');
    expect(drawer.toggleFiles()).toBe(false);
    expect(drawer.visible.value).toBe(false);

    drawer.openAt('artifacts');
    expect(drawer.visible.value).toBe(true);
    expect(drawer.tab.value).toBe('artifacts');
    drawer.toggle();
    expect(drawer.visible.value).toBe(false);
  });

  it('switches between docked and overlay without closing or losing preferred width', () => {
    // risk: narrow and hidden chat tabs must not silently close the drawer or overwrite its chosen size.
    const drawer = new ChatDrawerState();
    drawer.openAt('sulla');

    expect(drawer.resize(900, 1400)).toBe(true);
    expect(drawer.width.value).toBe(640);
    expect(drawer.preferredWidth.value).toBe(640);

    expect(drawer.fitAvailableWidth(900)).toBe(true);
    expect(drawer.width.value).toBe(380);
    expect(drawer.preferredWidth.value).toBe(640);

    expect(drawer.fitAvailableWidth(650)).toBe(true);
    expect(drawer.mode.value).toBe('overlay');
    expect(drawer.width.value).toBe(640);
    expect(drawer.open.value).toBe(true);

    expect(drawer.fitAvailableWidth(0)).toBe(false);
    expect(drawer.resize(220, 0)).toBe(false);
    expect(drawer.mode.value).toBe('overlay');
    expect(drawer.width.value).toBe(640);
    expect(drawer.preferredWidth.value).toBe(640);

    expect(drawer.fitAvailableWidth(1400)).toBe(true);
    expect(drawer.mode.value).toBe('docked');
    expect(drawer.width.value).toBe(640);
    expect(drawer.open.value).toBe(true);
  });
});
