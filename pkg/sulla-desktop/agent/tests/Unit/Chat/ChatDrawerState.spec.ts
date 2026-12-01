/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';
import { ref } from 'vue';

import { ChatDrawerState } from '@pkg/pages/chat/services/ChatDrawerState';

describe('ChatDrawerState opt-in gate', () => {
  it('does not open or mount while disabled, and closes immediately when disabled live', () => {
    // risk: disabled preference must not mount drawer panels that subscribe, fetch, or poll chat data.
    const enabled = ref(false);
    const drawer = new ChatDrawerState(enabled);

    expect(drawer.visible.value).toBe(false);
    drawer.toggle();
    drawer.openAt('files');
    expect(drawer.open.value).toBe(false);
    expect(drawer.visible.value).toBe(false);

    enabled.value = true;
    drawer.toggle();
    expect(drawer.visible.value).toBe(true);
    drawer.selectTab('for-you');
    expect(drawer.tab.value).toBe('for-you');

    enabled.value = false;
    expect(drawer.open.value).toBe(false);
    expect(drawer.visible.value).toBe(false);
    drawer.dispose();
  });

  it('switches between docked and overlay without closing or losing preferred width', () => {
    // risk: narrow and hidden chat tabs must not silently close the drawer or overwrite its chosen size.
    const enabled = ref(true);
    const drawer = new ChatDrawerState(enabled);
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
    drawer.dispose();
  });
});
