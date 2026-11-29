// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ConversationServerA2aCard from './ConversationServerA2aCard.vue';

describe('ConversationServerA2aCard', () => {
  it('renders an HTML-looking message body as inert text', () => {
    // risk: injection; persisted agent content must not create executable DOM when rendered in a card
    const body = '<img src=x onerror=alert(1)>';
    const wrapper = mount(ConversationServerA2aCard, {
      props: {
        card: {
          agentName: 'Agent one',
          body,
          status: 'Stored',
          attribution: 'Member',
          storageOnlyCaveat: 'Storage only, not delivery or read confirmation',
        },
      },
    });

    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.get('.conversation-server-a2a-card__body').text()).toBe(body);
    wrapper.unmount();
  });
});
