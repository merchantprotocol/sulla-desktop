// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';

import HtmlArtifact from '../../../../pages/chat/components/artifact/panes/HtmlArtifact.vue';

// jsdom has no ResizeObserver; the component uses it only to size the frame.
globalThis.ResizeObserver ??= class { observe() {} disconnect() {} } as any;

const mounted: { unmount(): void }[] = [];

function render(html: string) {
  const wrapper = mount(HtmlArtifact, { props: { payload: { html } as any }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper.find('iframe').element as HTMLIFrameElement;
}

describe('agent-authored HTML artifacts stay isolated from the chat that hosts them', () => {
  afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()) });

  it('never runs artifact script in the chat page', () => {
    // risk: authorization — artifact script in a Node-enabled, webSecurity-off chat page could answer approvals
    const frame = render('<p>report</p><script>window.parent.__artifactPwned = 1</script>');
    const tokens = (frame.getAttribute('sandbox') ?? '').split(/\s+/);

    expect(tokens).not.toContain('allow-scripts');
    expect(tokens).not.toContain('allow-top-navigation');
    expect(tokens).not.toContain('allow-popups');
    expect(tokens).not.toContain('allow-forms');
  });
});
