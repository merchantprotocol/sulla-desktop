// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { InlineBrowserBoundsReporter, type InlineBrowserBoundsState } from './InlineBrowserBoundsReporter';

const visibleState = (): InlineBrowserBoundsState => ({
  host: { left: 40.3, top: 80.2, right: 440.3, bottom: 360.2, width: 400, height: 280 },
  clip: { left: 20, top: 60, right: 700, bottom: 600, width: 680, height: 540 },
  viewportWidth: 900,
  viewportHeight: 700,
  intersectionVisible: true,
  documentVisible: true,
  routeVisible: true,
  tabActive: true,
});

describe('InlineBrowserBoundsReporter', () => {
  it('sends hidden bounds when the host is clipped out of the transcript viewport', () => {
    // risk: a native view escapes its DOM transcript clip and covers chat controls
    const send = vi.fn();
    const reporter = new InlineBrowserBoundsReporter('session-1', send);
    const state = visibleState();

    reporter.report(state);
    reporter.report({ ...state, host: { ...state.host, top: 560, bottom: 840 } });

    expect(send).toHaveBeenNthCalledWith(1, {
      sessionId: 'session-1',
      rect: { x: 40, y: 80, width: 400, height: 280 },
      visible: true,
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1',
      rect: { x: 40, y: 560, width: 400, height: 280 },
      visible: false,
    });
  });

  it('hides a host outside the window viewport even if its transcript clip extends farther', () => {
    // risk: a native view remains visible outside the chat window bounds
    const send = vi.fn();
    const reporter = new InlineBrowserBoundsReporter('session-offscreen', send);
    const state = visibleState();

    reporter.report({
      ...state,
      host: { ...state.host, top: 720, bottom: 1000 },
      clip: { ...state.clip, bottom: 1100 },
    });

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ visible: false, sessionId: 'session-offscreen' }));
  });

  it('hides when the document, route or chat tab is inactive and explicitly hides on teardown', () => {
    // risk: hidden or unmounted chat leaves a native browser view over the wrong page
    const send = vi.fn();
    const reporter = new InlineBrowserBoundsReporter('session-2', send);
    const state = visibleState();

    reporter.report({ ...state, tabActive: false });
    reporter.hide();

    expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({ visible: false, sessionId: 'session-2' }));
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({ visible: false, sessionId: 'session-2' }));
  });
});
