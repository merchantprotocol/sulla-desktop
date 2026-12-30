// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { INTEGRATION_PANEL_FRAME_NAME } from '../../../extensions/IntegrationPanelFrameContract';
import { IntegrationPanelFrameNavigationGuard } from '@pkg/main/IntegrationPanelFrameNavigationGuard';

describe('IntegrationPanelFrameNavigationGuard', () => {
  // risk: plugin escape — a sandboxed panel cannot navigate itself to an external document.
  it('prevents a plugin panel self-navigation to an external URL in the main process', () => {
    const webContents = new EventEmitter() as EventEmitter & { mainFrame?: unknown };
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame: { name: INTEGRATION_PANEL_FRAME_NAME, processId: 7, routingId: 9, url: 'about:srcdoc' },
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // risk: mutable frame name — a plugin cannot clear window.name after frame creation to evade navigation checks.
  it('keeps the frame id recorded when plugin code changes its name after creation', () => {
    const trustedHostFrame = { processId: 3, routingId: 4, name: '', url: 'app://./index.html' };
    const webContents = Object.assign(new EventEmitter(), { mainFrame: trustedHostFrame });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    const frame = {
      name: INTEGRATION_PANEL_FRAME_NAME,
      processId: 7,
      routingId: 9,
      url: 'about:blank',
      parent: trustedHostFrame,
    };
    webContents.emit('frame-created', {}, { frame });
    frame.name = '';
    frame.url = 'about:srcdoc';
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // risk: missed initial commit — a srcdoc plugin frame with a cleared name is still recognized without a prior frame-created record.
  it('recognizes an opaque srcdoc child when its name is empty at navigation time', () => {
    const trustedHostFrame = { processId: 3, routingId: 4, name: '', url: 'app://./index.html' };
    const webContents = Object.assign(new EventEmitter(), { mainFrame: trustedHostFrame });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame: { name: '', processId: 7, routingId: 9, url: 'about:srcdoc', parent: trustedHostFrame },
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // risk: popup escape — a panel's window.open cannot be routed through the host app's URL handler.
  it('identifies plugin-panel popups for explicit denial before host URL routing', () => {
    const webContents = new EventEmitter();
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);

    expect(guard.shouldBlockWindowOpen(webContents as never, {
      frame: { name: INTEGRATION_PANEL_FRAME_NAME, processId: 7, routingId: 9 },
    })).toBe(true);
  });

  // risk: redirect escape — a response redirect cannot move a known panel frame to a network document.
  it('blocks redirects initiated by a previously identified plugin panel frame', () => {
    const webContents = new EventEmitter();
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    webContents.emit('will-frame-navigate', {
      frame: { name: INTEGRATION_PANEL_FRAME_NAME, processId: 7, routingId: 9, url: 'about:srcdoc' },
      isMainFrame: false,
      url: 'about:blank',
      preventDefault: vi.fn(),
    });
    const preventDefault = vi.fn();

    webContents.emit('will-redirect', { preventDefault }, 'https://example.com/redirect', false, false, 7, 9);

    expect(preventDefault).toHaveBeenCalledOnce();
  });
});
