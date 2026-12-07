// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

import HtmlArtifact from '../../../../pages/chat/components/artifact/panes/HtmlArtifact.vue';

const mounted: { unmount(): void }[] = [];

function render(html: string) {
  const wrapper = mount(HtmlArtifact, { props: { payload: { html } as any }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper.find('iframe').element as HTMLIFrameElement;
}

describe('agent-authored HTML artifacts stay isolated from the chat that hosts them', () => {
  afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()) });

  it('runs artifact script in an opaque origin', () => {
    // risk: authorization — same-origin artifact script could drive the chat page, which may answer approvals
    const frame = render('<p>report</p>');
    const tokens = (frame.getAttribute('sandbox') ?? '').split(/\s+/);

    expect(tokens).toContain('allow-scripts');
    expect(tokens).not.toContain('allow-same-origin');
    expect(tokens).not.toContain('allow-top-navigation');
    expect(tokens).not.toContain('allow-popups');
  });

  it('sizes the frame only from its own height reports', () => {
    // risk: the artifact column collapses, or another frame resizes it
    const frame = render('<p>report</p>');
    const message = (source: MessageEventSource | null, data: unknown) => window.dispatchEvent(new MessageEvent('message', { source, data }));

    message(window, { type: 'sulla-html-artifact-height', height: 900 });
    expect(frame.style.height).toBe('');

    message(frame.contentWindow, { type: 'sulla-html-artifact-height', height: 412.2 });
    expect(frame.style.height).toBe('413px');

    message(frame.contentWindow, { type: 'sulla-html-artifact-height', height: Number.POSITIVE_INFINITY });
    message(frame.contentWindow, { type: 'sulla-html-artifact-height', height: 1e9 });
    expect(frame.style.height).toBe('100000px');
  });
});
