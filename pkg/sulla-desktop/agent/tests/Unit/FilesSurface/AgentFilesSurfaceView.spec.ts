// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for InternalTabViewManager.createAgentFilesSurface (QA path epic, PR #5030): the
// hidden Files renderer is parked off-screen, never throttled, and never joins the tab strip.
import { describe, expect, it, vi } from 'vitest';

const created = vi.hoisted(() => [] as any[]);

vi.mock('electron', () => ({
  default: { session: { fromPartition: () => ({}) }, app: { isPackaged: false } },
  app: { isPackaged: false },
  WebContentsView: class {
    webContents: any;
    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();
    constructor(public options: any) {
      const listeners: Record<string, (...args: any[]) => void> = {};
      this.webContents = {
        listeners,
        loadURL: vi.fn().mockResolvedValue(undefined),
        send: vi.fn(),
        invalidate: vi.fn(),
        setBackgroundThrottling: vi.fn(),
        on: vi.fn((event: string, listener: (...args: any[]) => void) => { listeners[event] = listener; }),
        once: vi.fn((event: string, listener: (...args: any[]) => void) => { listeners[event] = listener; }),
        removeListener: vi.fn(),
        isDestroyed: () => false,
        focus: vi.fn(),
        close: vi.fn(),
        reload: vi.fn(),
        reloadIgnoringCache: vi.fn(),
        isFocused: vi.fn(() => false),
      };
      created.push(this);
    }
  },
}));

import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

const ownerWindow = (id: number) => ({
  id,
  isDestroyed: vi.fn(() => false),
  once: vi.fn(),
  focus: vi.fn(),
  show: vi.fn(),
  webContents: { send: vi.fn() },
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
});
const manager = () => new (InternalTabViewManager as any)() as InternalTabViewManager;
const DESCRIPTOR = { id: 'surface-1', mode: 'paper', documentFile: { fileId: 'file-1', path: 'Projects/qa/plan.md', collectionId: 'c-1' } };

describe('InternalTabViewManager.createAgentFilesSurface', () => {
  // Story: S1 an agent opens a real Files editor without adding a tab or focusing any window
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the surface placed inside the window's visible area, throttled (input/paint stalls), focused, or announced to the tab strip
  it('mounts an unthrottled tab-host renderer parked fully left of the window and never focuses or messages the shell', () => {
    created.length = 0;
    const owner = ownerWindow(1);
    const instance = manager();
    const contents = instance.createAgentFilesSurface(owner as any, 'surface-1', 'main', DESCRIPTOR, { width: 390, height: 844 });

    const view = created.at(-1);
    expect(contents).toBe(view.webContents);
    expect(view.options.webPreferences.preload).toMatch(/filesSurfacePreload\.js$/);
    expect((instance as any).identifyChildView(view)).toMatchObject({ tabHost: false });
    expect(view.options.webPreferences.backgroundThrottling).toBe(false);
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: -490, y: 0, width: 390, height: 844 });
    // createView() records an initial visibility call; the attach invariant uses the true call.
    const lastVisibleTrueCall = view.setVisible.mock.calls.map((args: any[]) => args[0]).lastIndexOf(true);
    expect(lastVisibleTrueCall).toBeGreaterThanOrEqual(0);
    expect(view.setBounds.mock.invocationCallOrder[0]).toBeLessThan(view.setVisible.mock.invocationCallOrder[lastVisibleTrueCall]);
    expect(view.setVisible.mock.invocationCallOrder[lastVisibleTrueCall]).toBeLessThan(owner.contentView.addChildView.mock.invocationCallOrder[0]);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(view, 0);
    // The renderer must not navigate until the pre-navigation safety shim is installed.
    expect(view.webContents.loadURL).not.toHaveBeenCalled();
    instance.startAgentFilesSurface('surface-1');
    instance.startAgentFilesSurface('surface-1');
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(String(view.webContents.loadURL.mock.calls[0][0])).toContain('tabHost=1&tabId=surface-1&windowKey=main');
    expect(owner.focus).not.toHaveBeenCalled();
    expect(owner.show).not.toHaveBeenCalled();
    expect(view.webContents.focus).not.toHaveBeenCalled();
    instance.notifyTabUpdate(contents as any, 'surface-1', DESCRIPTOR);
    instance.notifyChatRunning(contents as any, 'surface-1', true);
    view.webContents.listeners['did-finish-load']?.();
    view.webContents.listeners['render-process-gone']?.({}, { reason: 'crashed' });
    expect(owner.webContents.send).not.toHaveBeenCalled();
  });

  // Story: S1 a normal Paper tab is still throttled when hidden (only agent surfaces opt out)
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the agent-surface flag leaking into ordinary tabs and burning CPU in background
  it('ordinary paper tabs keep background throttling', () => {
    created.length = 0;
    const instance = manager();
    instance.activate(ownerWindow(2) as any, 'human-paper', 'main', { x: 0, y: 0, width: 800, height: 600 }, { id: 'human-paper', mode: 'paper' });
    expect(created.at(-1).options.webPreferences.backgroundThrottling).toBe(true);
  });

  // Story: S4 the surface viewport is validated 320-3840 x 320-2160
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a renderer created at an invalid size, or a refused request leaving a half-registered tab
  it.each([
    { width: 319, height: 844 }, { width: 3841, height: 844 }, { width: 390, height: 319 }, { width: 390, height: 2161 }, { width: 390.5, height: 844 },
  ])('refuses viewport %j without creating a renderer', (viewport) => {
    created.length = 0;
    const owner = ownerWindow(3);
    const instance = manager() as any;
    expect(() => instance.createAgentFilesSurface(owner, 'surface-x', 'main', DESCRIPTOR, viewport)).toThrow(/viewport is invalid/);
    expect(created).toHaveLength(0);
    expect(instance.tabs.has('surface-x')).toBe(false);
  });

  it('accepts the exact viewport bounds', () => {
    const instance = manager();
    expect(() => instance.createAgentFilesSurface(ownerWindow(4) as any, 'min', 'main', DESCRIPTOR, { width: 320, height: 320 })).not.toThrow();
    expect(() => instance.createAgentFilesSurface(ownerWindow(4) as any, 'max', 'main', DESCRIPTOR, { width: 3840, height: 2160 })).not.toThrow();
  });

  // Story: S5/S6 a surface can never take over an existing human tab
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a surface id colliding with (and replacing) a human tab, an empty/oversized id, or a destroyed window
  it('refuses an id already in use, an invalid id, a missing window key, or a destroyed owner', () => {
    const owner = ownerWindow(5);
    const instance = manager() as any;
    instance.activate(owner, 'human-tab', 'main', { x: 0, y: 0, width: 800, height: 600 }, { id: 'human-tab', mode: 'paper' });
    const humanView = instance.tabs.get('human-tab').view;
    const size = { width: 1440, height: 900 };

    expect(() => instance.createAgentFilesSurface(owner, 'human-tab', 'main', DESCRIPTOR, size)).toThrow(/already in use/);
    expect(instance.tabs.get('human-tab').view).toBe(humanView);
    expect(() => instance.createAgentFilesSurface(owner, '', 'main', DESCRIPTOR, size)).toThrow(/invalid/);
    expect(() => instance.createAgentFilesSurface(owner, 'x'.repeat(129), 'main', DESCRIPTOR, size)).toThrow(/invalid/);
    expect(() => instance.createAgentFilesSurface(owner, 'ok', '', DESCRIPTOR, size)).toThrow(/window key/);
    owner.isDestroyed.mockReturnValue(true);
    expect(() => instance.createAgentFilesSurface(owner, 'ok', 'main', DESCRIPTOR, size)).toThrow(/not available/);
  });

  // Story: S1/S5 closing a surface tears its renderer down
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a closed surface left attached to the window or its renderer left running
  it('destroy detaches and closes the surface renderer', () => {
    const owner = ownerWindow(6);
    const instance = manager() as any;
    const contents = instance.createAgentFilesSurface(owner, 'surface-6', 'main', DESCRIPTOR, { width: 1440, height: 900 });
    instance.destroy(owner, 'surface-6');
    expect(owner.contentView.removeChildView).toHaveBeenCalled();
    expect(contents.close).toHaveBeenCalled();
    expect(instance.tabs.has('surface-6')).toBe(false);
  });

  // Story: S1 the human's Cmd+R reloads the human's tab, never the agent's hidden surface
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: visibleTabFor() picking the always-"visible" off-screen surface as the tab the human is looking at.
  // Found on epic head 4dd0454d (surface registered visible:true and not excluded); fixed by fix/files-surface-review.
  it('visibleTabFor ignores an agent Files surface and reports the human tab', () => {
    const owner = ownerWindow(7);
    const instance = manager() as any;
    instance.createAgentFilesSurface(owner, 'surface-7', 'main', DESCRIPTOR, { width: 1440, height: 900 });
    instance.activate(owner, 'human-paper', 'main', { x: 0, y: 0, width: 800, height: 600 }, { id: 'human-paper', mode: 'paper' });

    expect(instance.visibleTabFor(owner)).toBe('human-paper');
    instance.setVisible(owner, 'human-paper', false);
    expect(instance.visibleTabFor(owner)).not.toBe('surface-7');
  });
});
