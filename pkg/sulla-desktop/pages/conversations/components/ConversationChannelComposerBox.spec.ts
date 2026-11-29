// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { ConversationChannelComposer, type ConversationChannelSubmission } from '../ConversationChannelComposer';
import ConversationChannelComposerBox from './ConversationChannelComposerBox.vue';

const baseProps = (composer = new ConversationChannelComposer()) => ({
  composer,
  serverId: 'server-a',
  channelId: 'channel-a',
  channelName: 'general',
  online: true,
  sendMessage: vi.fn(async () => undefined),
});

describe('ConversationChannelComposerBox', () => {
  it('keeps per-channel drafts through parent refreshes and channel switches', async () => {
    // risk: data loss/privacy; rerendering or changing channels must not replace another channel's draft
    const props = baseProps();
    const wrapper = mount(ConversationChannelComposerBox, { props });
    await wrapper.get('textarea').setValue('first channel draft');
    await wrapper.setProps({ channelName: 'renamed channel' });
    expect(wrapper.get('textarea').element.value).toBe('first channel draft');

    await wrapper.setProps({ channelId: 'channel-b', channelName: 'second' });
    await wrapper.get('textarea').setValue('second channel draft');
    await wrapper.setProps({ channelId: 'channel-a', channelName: 'general' });

    expect(wrapper.get('textarea').element.value).toBe('first channel draft');
    expect(props.composer.draft({ serverId: 'server-a', channelId: 'channel-b' })).toBe('second channel draft');
  });

  it('sends once on Enter, preserves Shift+Enter, and keeps offline text editable', async () => {
    // risk: irreversible side effect; keyboard handling must send only on plain Enter
    const props = baseProps();
    const wrapper = mount(ConversationChannelComposerBox, { props });
    const textarea = wrapper.get('textarea');
    await textarea.setValue('hello channel');

    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false, isComposing: false });
    await flushPromises();
    expect(props.sendMessage).toHaveBeenCalledTimes(1);
    expect(props.sendMessage).toHaveBeenCalledWith({
      serverId: 'server-a',
      channelId: 'channel-a',
      body: 'hello channel',
      sourceDraft: 'hello channel',
    });
    expect(wrapper.emitted('submit')).toBeUndefined();
    expect(wrapper.emitted('sent')).toHaveLength(1);
    expect(textarea.element.value).toBe('');

    await textarea.setValue('line one');
    const shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true, bubbles: true });
    textarea.element.dispatchEvent(shiftEnter);
    expect(shiftEnter.defaultPrevented).toBe(false);
    expect(props.sendMessage).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ online: false });
    expect(wrapper.get('button[type="submit"]').attributes('disabled')).toBeDefined();
    expect(textarea.attributes('disabled')).toBeUndefined();
    expect(props.composer.draft({ serverId: 'server-a', channelId: 'channel-a' })).toBe('line one');
  });

  it('keeps a native submit listener from becoming a second send path', async () => {
    // risk: irreversible side effect; a parent listener must not double-send the form's native submit event
    const props = baseProps();
    const parentSubmit = vi.fn();
    const wrapper = mount(ConversationChannelComposerBox, { props, attrs: { onSubmit: parentSubmit } });
    await wrapper.get('textarea').setValue('one message');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(props.sendMessage).toHaveBeenCalledTimes(1);
    expect(parentSubmit).not.toHaveBeenCalled();
    expect(wrapper.emitted('submit')).toBeUndefined();
  });

  it('does not send Enter during IME composition or while the IME key code is active', async () => {
    // risk: irreversible side effect; IME confirmation Enter must not submit a partial message
    const props = baseProps();
    const wrapper = mount(ConversationChannelComposerBox, { props });
    const textarea = wrapper.get('textarea');
    await textarea.setValue('日本語入力');

    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false, isComposing: true, keyCode: 13 });
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 229 });
    await flushPromises();

    expect(props.sendMessage).not.toHaveBeenCalled();
    expect(textarea.element.value).toBe('日本語入力');
  });

  it('inserts canonical mentions, clamps input to 4000 characters, and retains a failed send', async () => {
    // risk: data integrity/security; mention identity and the full unsent message must survive validation/network errors
    const props = {
      ...baseProps(),
      mentions: [{ id: 'user-a', name: 'Ada' }],
      sendMessage: vi.fn(async (_submission: ConversationChannelSubmission): Promise<unknown> => { throw new Error('network detail'); }),
    };
    const wrapper = mount(ConversationChannelComposerBox, { props });
    const textarea = wrapper.get('textarea');
    await textarea.setValue('@Ad');
    await wrapper.get('[role="group"] button').trigger('mousedown');
    expect(textarea.element.value).toBe('<@user-a> ');
    expect(props.composer.draft({ serverId: 'server-a', channelId: 'channel-a' })).toBe('<@user-a> ');

    await textarea.setValue('x'.repeat(4001));
    expect(textarea.element.value).toHaveLength(4000);
    await textarea.trigger('keydown', { key: 'Enter', shiftKey: false, isComposing: false });
    await flushPromises();

    expect(props.sendMessage).toHaveBeenCalledTimes(1);
    expect(props.sendMessage.mock.calls[0][0].body).toHaveLength(4000);
    expect(textarea.element.value).toHaveLength(4000);
    expect(wrapper.find('.cc-compose-error').exists()).toBe(true);
  });

  it('selects mention buttons with Enter and Space keyboard activation', async () => {
    // risk: data accuracy/accessibility; keyboard selection must insert the same canonical member token as a click
    const props = {
      ...baseProps(),
      mentions: [{ id: 'user-a', name: 'Ada' }],
    };
    const wrapper = mount(ConversationChannelComposerBox, { props });
    const textarea = wrapper.get('textarea');

    for (const key of ['Enter', ' ']) {
      await textarea.setValue('@Ad');
      const option = wrapper.get('[role="group"] button');
      await option.trigger('keydown', { key });
      await flushPromises();
      expect(textarea.element.value).toBe('<@user-a> ');
      expect(wrapper.emitted('mention-selected')?.at(-1)).toEqual([props.mentions[0]]);
    }
  });

  it('selects a mention candidate on click', async () => {
    // risk: data accuracy; pointer users must insert the canonical member token without retyping an identity
    const props = {
      ...baseProps(),
      mentions: [{ id: 'user-a', name: 'Ada' }],
    };
    const wrapper = mount(ConversationChannelComposerBox, { props });
    const textarea = wrapper.get('textarea');
    await textarea.setValue('@Ad');
    await wrapper.get('[role="group"] button').trigger('click');

    expect(textarea.element.value).toBe('<@user-a> ');
    expect(wrapper.emitted('mention-selected')).toEqual([[props.mentions[0]]]);
  });
});
