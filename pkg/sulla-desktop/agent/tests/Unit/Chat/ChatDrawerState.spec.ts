// SPDX-License-Identifier: GPL-2.0-or-later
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
});
