// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import ScrollPill from './ScrollPill.vue';

describe('ScrollPill', () => {
  it('emits a jump when activated', async () => { // risk: user navigation — activation must reach Transcript's newest-message jump
    const wrapper = mount(ScrollPill, { props: { visible: true, standard: true } });

    await wrapper.get('button').trigger('click');

    expect(wrapper.emitted('jump')).toHaveLength(1);
  });

  it('removes the control when the parent clears the new-message state', async () => {
    const wrapper = mount(ScrollPill, { props: { visible: true, standard: true } });

    await wrapper.setProps({ visible: false });

    expect(wrapper.find('button').exists()).toBe(false);
  });
});
