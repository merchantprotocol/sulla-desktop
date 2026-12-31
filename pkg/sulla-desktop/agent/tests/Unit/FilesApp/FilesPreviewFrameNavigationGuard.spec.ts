// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default:         { session: { fromPartition: () => ({}) }, app: { isPackaged: false } },
  app:             { isPackaged: false },
  WebContentsView: class {
    webContents: EventEmitter & {
      loadURL:                 ReturnType<typeof vi.fn>;
      send:                    ReturnType<typeof vi.fn>;
      invalidate:              ReturnType<typeof vi.fn>;
      setBackgroundThrottling: ReturnType<typeof vi.fn>;
      isDestroyed:             () => boolean;
      focus:                   ReturnType<typeof vi.fn>;
      close:                   ReturnType<typeof vi.fn>;
      reload:                  ReturnType<typeof vi.fn>;
      reloadIgnoringCache:     ReturnType<typeof vi.fn>;
      isFocused:               ReturnType<typeof vi.fn>;
    };
    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();

    constructor(public options: unknown) {
      const emitter = new EventEmitter();

      this.webContents = Object.assign(emitter, {
        loadURL:                 vi.fn().mockResolvedValue(undefined),
        send:                    vi.fn(),
        invalidate:              vi.fn(),
        setBackgroundThrottling: vi.fn(),
        isDestroyed:             () => false,
        focus:                   vi.fn(),
        close:                   vi.fn(),
        reload:                  vi.fn(),
        reloadIgnoringCache:     vi.fn(),
        isFocused:               vi.fn(() => false),
      });
    }
  },
}));

vi.mock('@pkg/utils/logging', () => {
  const noopLogger = {
    info:  vi.fn(),
    warn:  vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log:   vi.fn(),
  };

  return {
    default: new Proxy({}, { get: () => noopLogger }),
  };
});

import {
  FilesPreviewFrameNavigationGuard,
  type FilesPreviewFrameNavigationDetails,
} from '@pkg/main/FilesPreviewFrameNavigationGuard';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

describe('FilesPreviewFrameNavigationGuard', () => {
  const guard = new FilesPreviewFrameNavigationGuard();

  // Story: Sandboxed Files App preview subframes cannot escape sulla-files-preview: to external or local origins while normal frames and about:srcdoc stay unaffected
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 subframe navigation guard, SHOULD-5)
  // Catches: preview iframes navigating to https://, file://, app://, javascript:, or malformed URLs, or accidentally blocking normal app/browser frames or live HTML about:srcdoc editing
  it('blocks non-preview and malformed subframe navigations from sulla-files-preview: while allowing preview, about:srcdoc, main-frame, and non-preview frames', () => {
    const previewFrame = { url: 'sulla-files-preview://550e8400-e29b-41d4-a716-446655440000/morning-report.html' };

    // Cross-scheme and malformed destinations from a preview subframe are blocked.
    for (const blockedUrl of [
      'https://evil.example/exfil',
      'http://127.0.0.1:8080/internal',
      'file:///etc/passwd',
      'app://sulla/files',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'not a valid url',
      '',
    ]) {
      expect(guard.shouldBlock({ isMainFrame: false, url: blockedUrl, frame: previewFrame })).toBe(true);
    }

    // Same-scheme preview navigations and about:srcdoc (used by live HTML editor) are allowed.
    expect(guard.shouldBlock({
      isMainFrame: false,
      url:         'sulla-files-preview://660e8400-e29b-41d4-a716-446655440000/checkin.html?day=2#top',
      frame:       previewFrame,
    })).toBe(false);
    expect(guard.shouldBlock({
      isMainFrame: false,
      url:         'about:srcdoc',
      frame:       previewFrame,
    })).toBe(false);

    // Main-frame navigations and non-preview subframes are never blocked.
    expect(guard.shouldBlock({
      isMainFrame: true,
      url:         'https://example.com/',
      frame:       previewFrame,
    })).toBe(false);
    expect(guard.shouldBlock({
      isMainFrame: false,
      url:         'https://example.com/',
      frame:       { url: 'https://docs.example.com/page' },
    })).toBe(false);
    expect(guard.shouldBlock({
      isMainFrame: false,
      url:         'https://example.com/',
      frame:       { url: 'app://sulla/files' },
    })).toBe(false);
    expect(guard.shouldBlock({
      isMainFrame: false,
      url:         'https://example.com/',
      frame:       null,
    })).toBe(false);
  });

  // Story: Attaching FilesPreviewFrameNavigationGuard to a WebContents prevents blocked subframe navigations via preventDefault() without interfering with allowed ones
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 will-frame-navigate wiring, SHOULD-5)
  // Catches: attach() failing to subscribe to will-frame-navigate or failing to call preventDefault() on blocked navigations
  it('calls preventDefault() via will-frame-navigate only when a preview subframe attempts a blocked navigation', () => {
    const wc = new EventEmitter();

    guard.attach(wc as never);

    const blockedPrevent = vi.fn();
    const blockedDetails: FilesPreviewFrameNavigationDetails = {
      isMainFrame:    false,
      url:            'https://evil.example/',
      frame:          { url: 'sulla-files-preview://tok-1/morning-report.html' },
      preventDefault: blockedPrevent,
    };

    wc.emit('will-frame-navigate', blockedDetails);
    expect(blockedPrevent).toHaveBeenCalledTimes(1);

    const allowedPrevent = vi.fn();
    const allowedDetails: FilesPreviewFrameNavigationDetails = {
      isMainFrame:    false,
      url:            'sulla-files-preview://tok-2/checkin.html',
      frame:          { url: 'sulla-files-preview://tok-1/morning-report.html' },
      preventDefault: allowedPrevent,
    };

    wc.emit('will-frame-navigate', allowedDetails);
    expect(allowedPrevent).not.toHaveBeenCalled();

    const nonPreviewPrevent = vi.fn();

    wc.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'https://example.org/',
      frame:          { url: 'app://sulla/chat' },
      preventDefault: nonPreviewPrevent,
    });
    expect(nonPreviewPrevent).not.toHaveBeenCalled();
  });

  // Story: InternalTabViewManager enforces preview subframe containment on every WebContentsView, blocking cross-scheme escapes and un-initiated cross-token navigations while permitting same-token navigation and host-initiated preview transitions
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 WebContentsView subframe guard, PR #4195 / SHOULD-5); Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md & ACCEPTANCE-start-page-pills.md (Epic A MF-2 preview containment)
  // Catches: FilesPreviewFrameNavigationGuard missing on WebContentsView tabs, un-initiated/preview-initiated cross-token escapes, or host-initiated Files App page transitions and about:srcdoc reloads being blocked
  it('attaches will-frame-navigate containment on InternalTabViewManager WebContentsViews, blocking cross-scheme and un-initiated cross-token escapes while allowing same-token and host-initiated transitions', () => {
    const ownerWindow = {
      id:          501,
      isDestroyed: () => false,
      once:        vi.fn(),
      webContents: { send: vi.fn() },
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };
    const tabManager = new InternalTabViewManager();

    tabManager.activate(
      ownerWindow as never,
      'files-tab-guard',
      'main',
      { x: 0, y: 0, width: 800, height: 600 },
      { id: 'files-tab-guard', mode: 'files' },
    );

    const tabs = (tabManager as unknown as { tabs: Map<string, { view?: { webContents: EventEmitter } }> }).tabs;
    const viewWebContents = tabs.get('files-tab-guard')?.view?.webContents;

    expect(viewWebContents).toBeDefined();
    expect(viewWebContents!.listenerCount('will-frame-navigate')).toBeGreaterThanOrEqual(1);

    // Cross-scheme escape from a sulla-files-preview: subframe is blocked.
    const blockedPrevent = vi.fn();

    viewWebContents!.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'https://evil.example/steal',
      frame:          { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      preventDefault: blockedPrevent,
    });
    expect(blockedPrevent).toHaveBeenCalledTimes(1);

    // Un-initiated and preview-initiated cross-token navigations are blocked (Epic A MF-2).
    const crossTokenBlocked = vi.fn();

    viewWebContents!.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'sulla-files-preview://tok-tab-2/checkin.html',
      frame:          { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      preventDefault: crossTokenBlocked,
    });
    viewWebContents!.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'sulla-files-preview://tok-tab-2/checkin.html',
      frame:          { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      initiator:      { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      preventDefault: crossTokenBlocked,
    });
    expect(crossTokenBlocked).toHaveBeenCalledTimes(2);

    // Same-token preview navigation without a host initiator, plus host-initiated cross-token
    // preview transitions and about:srcdoc reloads, remain allowed.
    const allowedPrevent = vi.fn();

    viewWebContents!.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'sulla-files-preview://tok-tab/checkin.html',
      frame:          { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      preventDefault: allowedPrevent,
    });
    viewWebContents!.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'sulla-files-preview://tok-tab-2/checkin.html',
      frame:          { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      initiator:      { url: 'app://./agent.html' },
      preventDefault: allowedPrevent,
    });
    viewWebContents!.emit('will-frame-navigate', {
      isMainFrame:    false,
      url:            'about:srcdoc',
      frame:          { url: 'sulla-files-preview://tok-tab/morning-report.html' },
      initiator:      { url: 'app://./agent.html' },
      preventDefault: allowedPrevent,
    });
    expect(allowedPrevent).not.toHaveBeenCalled();

    tabManager.destroy(ownerWindow as never, 'files-tab-guard');
  });
});
