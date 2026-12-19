// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

import DocumentLoadingState from '@pkg/pages/files/editor/DocumentLoadingState.vue';

const mounted: VueWrapper[] = [];

function mountState(props: { message?: string; variant?: 'loading' | 'error'; showRefresh?: boolean } = {}) {
  const wrapper = mount(DocumentLoadingState, { props });
  mounted.push(wrapper);
  return wrapper;
}

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
});

describe('DocumentLoadingState (shared loading & error state)', () => {
  // Story: Document loading shows one unified centered progress bar above the status message with polite live-region semantics
  // Asked: 2026-12-18 · Source: Sulla Desktop chat / Epic C Product Owner brief (Story 1)
  // Catches: missing or duplicated progress bar, progress bar rendered below the message, wrong ARIA role in loading state, or unexpected Refresh button
  it('renders the loading progress bar above the message with status live-region semantics and no Refresh button by default', () => {
    const wrapper = mountState();

    const shell = wrapper.find('.document-loading-shell');
    expect(shell.exists()).toBe(true);
    expect(shell.classes()).not.toContain('is-error');
    expect(shell.attributes('role')).toBe('status');
    expect(shell.attributes('aria-live')).toBe('polite');

    const card = shell.find('.document-loading-card');
    expect(card.exists()).toBe(true);
    expect(card.attributes('role')).toBeUndefined();

    const tracks = card.findAll('.document-loading-track');
    const bars = card.findAll('.document-loading-bar');
    expect(tracks).toHaveLength(1);
    expect(bars).toHaveLength(1);
    expect(tracks[0].attributes('aria-hidden')).toBe('true');
    expect(tracks[0].find('.document-loading-bar').exists()).toBe(true);

    const message = card.find('.document-loading-message');
    expect(message.exists()).toBe(true);
    expect(message.classes()).not.toContain('is-error');
    expect(message.text()).toBe('Loading document…');

    // Progress track must appear before the message inside the card.
    const children = Array.from(card.element.children);
    expect(children.indexOf(tracks[0].element)).toBeLessThan(children.indexOf(message.element));

    expect(wrapper.find('.document-loading-refresh').exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  // Story: Boot/connecting loading states can display a custom message and a working Refresh button while keeping the same progress bar
  // Asked: 2026-12-18 · Source: Sulla Desktop chat / Epic C Product Owner brief (Story 1, Story 3)
  // Catches: connecting state losing the progress bar, hiding the custom message, or failing to emit refresh on button click
  it('renders custom loading copy and emits refresh when showRefresh is enabled', async() => {
    const wrapper = mountState({
      message:     'Starting Sulla Files…',
      variant:     'loading',
      showRefresh: true,
    });

    expect(wrapper.find('.document-loading-shell').attributes('role')).toBe('status');
    expect(wrapper.findAll('.document-loading-bar')).toHaveLength(1);
    expect(wrapper.find('.document-loading-message').text()).toBe('Starting Sulla Files…');

    const refreshBtn = wrapper.find('button.document-loading-refresh');
    expect(refreshBtn.exists()).toBe(true);
    expect(refreshBtn.attributes('type')).toBe('button');
    expect(refreshBtn.text().trim()).toBe('Refresh');

    await refreshBtn.trigger('click');
    expect(wrapper.emitted('refresh')).toHaveLength(1);
  });

  // Story: Error states switch to an alert card with no progress bar and emit refresh when clicked
  // Asked: 2026-12-18 · Source: Sulla Desktop chat / Epic C Product Owner brief (Story 3)
  // Catches: error card showing an endless progress bar, missing role="alert", retaining role="status", or broken Refresh emission
  it('renders error variant with role="alert", no progress bar, error message styling, and working Refresh emission', async() => {
    const wrapper = mountState({
      variant:     'error',
      message:     'This file is no longer available',
      showRefresh: true,
    });

    const shell = wrapper.find('.document-loading-shell');
    expect(shell.exists()).toBe(true);
    expect(shell.classes()).toContain('is-error');
    expect(shell.attributes('role')).toBeUndefined();
    expect(shell.attributes('aria-live')).toBeUndefined();

    const card = shell.find('.document-loading-card');
    expect(card.exists()).toBe(true);
    expect(card.attributes('role')).toBe('alert');

    expect(wrapper.find('.document-loading-track').exists()).toBe(false);
    expect(wrapper.find('.document-loading-bar').exists()).toBe(false);

    const message = card.find('.document-loading-message');
    expect(message.exists()).toBe(true);
    expect(message.classes()).toContain('is-error');
    expect(message.text()).toBe('This file is no longer available');

    const refreshBtn = card.find('button.document-loading-refresh');
    expect(refreshBtn.exists()).toBe(true);
    expect(refreshBtn.attributes('type')).toBe('button');

    await refreshBtn.trigger('click');
    expect(wrapper.emitted('refresh')).toHaveLength(1);
  });
});
