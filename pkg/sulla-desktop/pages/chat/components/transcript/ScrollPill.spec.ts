// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import path from 'node:path';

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

  it('uses a solid accent background and contrasting text instead of a transparent overlay', () => {
    const source = readFileSync(path.resolve(__dirname, 'ScrollPill.vue'), 'utf8');
    const style = source.slice(source.indexOf('<style'));

    expect(style).toContain('background: var(--accent);');
    expect(style).toContain('color: var(--text-on-accent);');
    expect(style).not.toMatch(/background:\s*transparent/);
  });
});
