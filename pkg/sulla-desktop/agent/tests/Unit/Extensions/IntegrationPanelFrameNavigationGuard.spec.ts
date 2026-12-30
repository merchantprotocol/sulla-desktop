// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { INTEGRATION_PANEL_FRAME_NAME } from '../../../extensions/IntegrationPanelFrameContract';
import { IntegrationPanelFrameNavigationGuard } from '@pkg/main/IntegrationPanelFrameNavigationGuard';

interface TestFrame {
  frameTreeNodeId: number;
  processId: number;
  routingId: number;
  name: string;
  url: string;
  origin?: string;
  parent?: TestFrame;
  framesInSubtree: TestFrame[];
}

function createMainFrame(): TestFrame {
  const frame: TestFrame = {
    frameTreeNodeId: 1,
    processId: 3,
    routingId: 4,
    name: '',
    url: 'app://./index.html',
    framesInSubtree: [],
  };
  frame.framesInSubtree = [frame];
  return frame;
}

function addChildFrame(mainFrame: TestFrame, frame: Omit<TestFrame, 'parent' | 'framesInSubtree'>): TestFrame {
  const child: TestFrame = { ...frame, parent: mainFrame, framesInSubtree: [] };
  mainFrame.framesInSubtree.push(child);
  return child;
}

class FakeWebContents extends EventEmitter {
  readonly setWebRTCIPHandlingPolicy = vi.fn();

  constructor(readonly mainFrame = createMainFrame()) {
    super();
  }
}

describe('IntegrationPanelFrameNavigationGuard', () => {
  // risk: plugin escape — a sandboxed panel cannot navigate itself to an external document.
  it('prevents a plugin panel self-navigation to an external URL in the main process', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:srcdoc',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // risk: mutable frame name — a plugin cannot clear window.name after frame creation to evade navigation checks.
  it('keeps the frame id recorded when plugin code changes its name after creation', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:blank',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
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
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: '',
      url: 'about:srcdoc',
      origin: 'null',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // risk: host frame compatibility — same-origin host srcdoc documents are not plugin frames.
  it('does not track a same-origin about:srcdoc child as a plugin frame', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: '',
      url: 'about:srcdoc',
      origin: 'app://.',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).not.toHaveBeenCalled();
  });

  // risk: popup escape — a panel's window.open cannot be routed through the host app's URL handler.
  it('identifies plugin-panel popups for explicit denial before host URL routing', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:srcdoc',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);

    expect(guard.shouldBlockWindowOpen(webContents as never, {
      frame: frame as never,
    })).toBe(true);
  });

  // risk: host popup compatibility — Sulla's own noreferrer links remain usable with a plugin frame mounted.
  it('allows a host noreferrer popup while a plugin frame is mounted', () => {
    const webContents = new FakeWebContents();
    const pluginFrame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:srcdoc',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    webContents.emit('frame-created', {}, { frame: pluginFrame });

    expect(guard.shouldBlockWindowOpen(webContents as never, {
      url: 'https://example.com',
      referrer: { url: '' },
    })).toBe(false);
    expect(guard.shouldBlockWindowOpen(webContents as never, {
      url: 'https://example.com',
      referrer: { url: 'app://./index.html' },
    })).toBe(false);
  });

  // risk: redirect escape — a response redirect cannot move a known panel frame to a network document.
  it('blocks redirects initiated by a previously identified plugin panel frame', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:srcdoc',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'about:blank',
      preventDefault: vi.fn(),
    });
    const preventDefault = vi.fn();

    webContents.emit('will-redirect', { preventDefault }, {
      url: 'https://example.com/redirect',
      isMainFrame: false,
      frame,
    });

    expect(preventDefault).toHaveBeenCalledOnce();
  });

  // risk: stale frame identity — a destroyed frame's browser-global id cannot leave redirect protection stale.
  it('drops a tracked frame id after the frame leaves the live frame tree', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:srcdoc',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    webContents.emit('frame-created', {}, { frame });
    frame.name = '';
    frame.origin = undefined;
    frame.url = 'about:srcdoc';
    webContents.mainFrame.framesInSubtree = [webContents.mainFrame];
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).not.toHaveBeenCalled();
  });

  // risk: stale frame identity — renderer teardown clears plugin frame ids before a replacement process navigates.
  it('clears tracked frame ids when the renderer process goes away', () => {
    const webContents = new FakeWebContents();
    const frame = addChildFrame(webContents.mainFrame, {
      frameTreeNodeId: 2,
      processId: 7,
      routingId: 9,
      name: INTEGRATION_PANEL_FRAME_NAME,
      url: 'about:srcdoc',
    });
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);
    webContents.emit('frame-created', {}, { frame });
    frame.name = '';
    webContents.emit('render-process-gone');
    const preventDefault = vi.fn();

    webContents.emit('will-frame-navigate', {
      frame,
      isMainFrame: false,
      url: 'https://example.com',
      preventDefault,
    });

    expect(preventDefault).not.toHaveBeenCalled();
  });

  // risk: network leaks — panels cannot expose direct WebRTC UDP addresses.
  it('restricts WebRTC IP handling for the panel host contents', () => {
    const webContents = new FakeWebContents();
    const guard = new IntegrationPanelFrameNavigationGuard();
    guard.attach(webContents as never);

    expect(webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  });
});
