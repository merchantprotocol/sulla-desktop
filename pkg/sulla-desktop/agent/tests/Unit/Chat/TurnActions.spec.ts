// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import TurnActions from '@pkg/pages/chat/components/transcript/TurnActions.vue';
import TurnUser from '@pkg/pages/chat/components/transcript/TurnUser.vue';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { asMessageId } from '@pkg/pages/chat/types/chat';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));

describe('actions under a Sulla reply', () => {
  // risk: the buttons floated over the next message and vanished on the way to them
  it('sit in their own row with labels for Copy and Reply and named icons for the rest', () => {
    const row = mount(TurnActions, { props: { role: 'sulla' } });

    expect(row.classes()).toContain('tact-sulla');
    expect(row.findAll('.tact-btn').map(b => b.text() || b.attributes('aria-label'))).toEqual(['Copy', 'Reply', 'Regenerate', 'Pin', 'Fork into a new chat']);
  });

  it('stay visible on the newest reply only', () => {
    expect(mount(TurnActions, { props: { role: 'sulla', latest: true } }).classes()).toContain('tact-latest');
    expect(mount(TurnActions, { props: { role: 'sulla' } }).classes()).not.toContain('tact-latest');
  });

  it('confirm a copy in place, then go back', async() => {
    vi.useFakeTimers();
    const row = mount(TurnActions, { props: { role: 'sulla' } });
    const copy = row.find('.tact-btn');

    await copy.trigger('click');
    expect(row.emitted('copy')).toHaveLength(1);
    expect(copy.text()).toBe('Copied');

    vi.advanceTimersByTime(1300);
    await row.vm.$nextTick();
    expect(copy.text()).toBe('Copy');
    vi.useRealTimers();
  });

  it('show whether the reply is pinned', () => {
    const pin = mount(TurnActions, { props: { role: 'sulla', pinned: true } }).find('[aria-label="Unpin"]');
    expect(pin.attributes('aria-pressed')).toBe('true');
  });

  it('offer Edit and Copy under your own message and confirm copy in place', async() => {
    vi.useFakeTimers();
    const row = mount(TurnActions, { props: { role: 'you' } });
    const buttons = row.findAll('.tact-btn');
    expect(row.classes()).toContain('tact-you');
    expect(buttons.map(b => b.text())).toEqual(['Edit', 'Copy']);

    await buttons[0].trigger('click');
    expect(row.emitted('edit')).toHaveLength(1);

    await buttons[1].trigger('click');
    expect(row.emitted('copy')).toHaveLength(1);
    expect(buttons[1].text()).toBe('Copied');

    vi.advanceTimersByTime(1300);
    await row.vm.$nextTick();
    expect(buttons[1].text()).toBe('Copy');
    vi.useRealTimers();
  });

  // risk: placing .tact-you inside the colored bubble or absolutely positioning it below the bubble
  // causes adjacent bubbles to cover Edit/Copy or forces a mismatched floating card overlay
  it('renders user meta actions as an in-flow sibling under the user bubble matching received meta flow', async() => {
    const controller = {
      editMessage:  vi.fn(),
      regenerate:   vi.fn(),
      remoteResend: undefined,
    };
    const wrapper = mount(TurnUser, {
      props: {
        msg: {
          id:        asMessageId('u-1'),
          kind:      'user',
          text:      'Check consistency',
          createdAt: Date.UTC(2026, 11, 19, 15, 0),
        },
      },
      global: {
        provide: { [ChatControllerKey as symbol]: controller },
        stubs:   { ChatContextMenu: true, EditOverlay: { template: '<div class="edit-overlay-stub" />' } },
      },
    });

    const turn = wrapper.get('.chat-turn.you');
    const bubble = turn.get(':scope > .user-bubble');
    const actions = turn.get(':scope > .tact.tact-you');

    expect(bubble.find('.chat-body').text()).toContain('Check consistency');
    expect(bubble.find('.tact-you').exists()).toBe(false);
    expect(actions.findAll('.tact-btn').map(b => b.text())).toEqual(['Edit', 'Copy']);

    await actions.findAll('.tact-btn')[0].trigger('click');
    expect(bubble.find('.edit-overlay-stub').exists()).toBe(true);
    expect(turn.find(':scope > .tact.tact-you').exists()).toBe(true);
  });

  it('keeps user meta actions in-flow and visually consistent with received meta options across views', () => {
    const turnActionsSrc = readFileSync(path.resolve(__dirname, '../../../../pages/chat/components/transcript/TurnActions.vue'), 'utf8');
    const readingCss = readFileSync(path.resolve(__dirname, '../../../../pages/chat/styles/reading.css'), 'utf8');
    const detailedSrc = readFileSync(path.resolve(__dirname, '../../../../pages/chat/components/transcript/DetailedTimeline.vue'), 'utf8');

    const tactYouRule = /\.tact-you\s*\{([^}]*)\}/.exec(turnActionsSrc)?.[1] ?? '';
    expect(tactYouRule).toContain('align-self: flex-end;');
    expect(tactYouRule).toContain('justify-content: flex-end;');
    expect(tactYouRule).not.toMatch(/position\s*:\s*absolute|z-index|border\s*:|box-shadow|background/);
    expect(turnActionsSrc).not.toMatch(/\.tact-you::before/);
    // Shared in-flow keyboard-focusable opacity behavior and Copy width reservation apply to both roles
    expect(turnActionsSrc).toMatch(/\.tact\s*\{[^}]*flex-wrap:\s*wrap;[^}]*opacity:\s*0;\s*visibility:\s*inherit;/s);
    expect(turnActionsSrc).toMatch(/\.tact\s+\.tact-btn:is\(\[aria-label="Copy"\],\s*\.tact-done\)/);

    // Bubble chrome lives on .user-bubble while .chat-turn.you is the flex column wrapper in both views
    expect(readingCss).toMatch(/\.chat-turn\.you\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*align-items:\s*flex-end;/s);
    expect(readingCss).toMatch(/\.chat-turn\.you\s+\.user-bubble\s*\{[^}]*background:\s*var\(--accent\);/s);
    expect(detailedSrc).toMatch(/\.dtr-message\[data-kind="user"\]\s*:deep\(\.chat-turn\.you\s+\.user-bubble\)\s*\{[^}]*background:\s*var\(--accent\);/s);
  });
});
