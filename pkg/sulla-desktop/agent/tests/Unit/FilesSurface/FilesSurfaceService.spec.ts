// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for hidden real-Files surface lifetimes and custody (QA path epic, PR #5030):
// only the opening caller may drive or close a surface; nothing reaches the human's tab strip.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  owner: undefined as any,
  windowKey: 'main' as string | null,
  quitHandlers: [] as Array<() => void>,
}));

vi.mock('electron', () => ({ app: { once: (_event: string, handler: () => void) => { harness.quitHandlers.push(handler); } } }));
vi.mock('@pkg/window/agentWindows', () => ({
  getActiveAgentWindow: () => harness.owner,
  agentWindowRegistry: { windowKeyOf: () => harness.windowKey },
}));
vi.mock('@pkg/window/internalTabViewManager', () => ({
  InternalTabViewManager: { getInstance: () => { throw new Error('specs inject the tab manager') } },
}));

import { FilesSurfaceService } from '@pkg/main/filesSurface/FilesSurfaceService';

class FakeContents {
  destroyed = false;
  attached = false;
  editorState: unknown = { state: 'ready' };
  readonly listeners = new Map<string, Array<() => void>>();
  readonly debugger = {
    isAttached: () => this.attached,
    attach: vi.fn(() => { this.attached = true; }),
    detach: vi.fn(() => { this.attached = false; }),
    sendCommand: vi.fn(async() => ({})),
  };
  isDestroyed() { return this.destroyed; }
  isCrashed() { return false; }
  isLoading() { return false; }
  isLoadingMainFrame() { return false; }
  getURL() { return 'app://index.html'; }
  getOSProcessId() { return 7; }
  enableDeviceEmulation() {}
  disableDeviceEmulation() {}
  on(event: string, listener: () => void) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this; }
  once(event: string, listener: () => void) { return this.on(event, listener); }
  removeListener() { return this; }
  emit(event: string) { for (const listener of this.listeners.get(event) ?? []) listener(); }
  async executeJavaScript(script: string) {
    if (script.includes('MutationObserver')) return this.editorState;
    return { title: 'plan.md', visibleText: 'Plan', focusedElement: null, controls: [] };
  }
}

/** Records what the service asks of InternalTabViewManager; never adds anything to a tab strip. */
class FakeTabManager {
  readonly created: Array<{ tabId: string; windowKey: string; descriptor: any; viewport: any }> = [];
  readonly contents = new Map<string, FakeContents>();
  readonly destroyed: string[] = [];
  nextEditorState: unknown = { state: 'ready' };
  createAgentFilesSurface = vi.fn((_owner: unknown, tabId: string, windowKey: string, descriptor: any, viewport: any) => {
    this.created.push({ tabId, windowKey, descriptor, viewport });
    const contents = new FakeContents();
    contents.editorState = this.nextEditorState;
    this.contents.set(tabId, contents);
    return contents as any;
  });
  setBounds = vi.fn();
  destroy = vi.fn((_owner: unknown, tabId: string) => { this.destroyed.push(tabId); });
  activate = vi.fn();
  setVisible = vi.fn();
}

const TARGET = { fileId: 'file-1', path: 'Projects/qa/plan.md', collectionId: 'collection-1' };

function build() {
  const tabs = new FakeTabManager();
  const service = new FilesSurfaceService(tabs as any, () => harness.owner);
  return { service, tabs };
}

beforeEach(() => {
  harness.owner = { id: 1, isDestroyed: vi.fn(() => false), focus: vi.fn(), show: vi.fn(), moveTop: vi.fn() };
  harness.windowKey = 'main';
  harness.quitHandlers.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

describe('files_surface open', () => {
  // Story: S1 an agent opens a real Files document in a hidden surface with no new tab and no focus
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the surface created as a strip tab (activate), the window focused/shown, or the wrong file loaded
  it('creates an off-strip paper surface for the resolved file at 1440x900 and never touches the tab strip or window focus', async() => {
    const { service, tabs } = build();
    const opened = await service.open('job-a', TARGET);

    expect(opened).toMatchObject({ file_id: 'file-1', path: 'Projects/qa/plan.md', viewport: { width: 1440, height: 900 }, hidden: true });
    expect(tabs.created).toHaveLength(1);
    expect(tabs.created[0]).toMatchObject({
      tabId: opened.surface_id, windowKey: 'main', viewport: { width: 1440, height: 900 },
      descriptor: { mode: 'paper', title: 'plan.md', documentFile: { fileId: 'file-1', path: 'Projects/qa/plan.md', collectionId: 'collection-1' } },
    });
    expect(tabs.activate).not.toHaveBeenCalled();
    expect(tabs.setVisible).not.toHaveBeenCalled();
    expect(harness.owner.focus).not.toHaveBeenCalled();
    expect(harness.owner.show).not.toHaveBeenCalled();
    expect(harness.owner.moveTop).not.toHaveBeenCalled();
  });

  // Story: S1/S4 the agent can open straight at a mobile width
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the requested initial viewport ignored
  it('opens at a requested 390x844 viewport', async() => {
    const { service, tabs } = build();
    const opened = await service.open('job-a', TARGET, { width: 390, height: 844 });
    expect(opened.viewport).toEqual({ width: 390, height: 844 });
    expect(tabs.created[0].viewport).toEqual({ width: 390, height: 844 });
  });

  // Story: S1 invalid requests never create a renderer
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a hidden renderer leaked for an anonymous caller, unresolved file, bad viewport, or missing window
  it.each([
    ['empty caller', '  ', TARGET, undefined, /caller identity is missing/],
    ['unresolved file', 'job-a', { ...TARGET, collectionId: '' }, undefined, /resolved document file/],
    ['bad viewport', 'job-a', TARGET, { width: 200, height: 900 }, /viewport requires integer width/],
  ])('refuses %s before creating a surface', async(_label, caller, target, viewport, error) => {
    const { service, tabs } = build();
    await expect(service.open(caller as string, target as any, viewport as any)).rejects.toThrow(error as RegExp);
    expect(tabs.createAgentFilesSurface).not.toHaveBeenCalled();
  });

  it('refuses when the main window is missing or unregistered', async() => {
    const { service, tabs } = build();
    harness.windowKey = null;
    await expect(service.open('job-a', TARGET)).rejects.toThrow(/not registered/);
    harness.owner = null;
    await expect(service.open('job-a', TARGET)).rejects.toThrow(/not available/);
    expect(tabs.createAgentFilesSurface).not.toHaveBeenCalled();
  });

  // Story: S1 a file the real editor cannot load does not leave a hidden renderer behind
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a failed open leaking an orphaned off-screen renderer and a listed surface
  it('destroys the renderer and forgets the surface when the editor fails to load', async() => {
    const { service, tabs } = build();
    tabs.nextEditorState = { state: 'error', message: 'Unsupported file' };
    await expect(service.open('job-a', TARGET)).rejects.toThrow(/Unsupported file/);
    expect(tabs.destroyed).toEqual([tabs.created[0].tabId]);
    expect(service.list('job-a')).toEqual([]);
  });
});

describe('files_surface custody', () => {
  // Story: S5 only the opening agent can operate or close a surface
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: another agent reading, typing into, screenshotting, copying from, or closing someone else's surface
  it('every operation from another caller is refused as "not found or not owned" and changes nothing', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a', TARGET) as { surface_id: string };
    const contents = tabs.contents.get(id)!;
    contents.debugger.sendCommand.mockClear();
    service.clipboardSet('job-a', id, { 'text/plain': 'A only' });
    const notOwned = 'Files surface not found or not owned by this caller';

    const attempts: Array<() => unknown> = [
      () => service.read('job-b', id),
      () => service.click('job-b', id, undefined, 5, 5),
      () => service.hover('job-b', id, undefined, 5, 5),
      () => service.type('job-b', id, 'intruder'),
      () => service.press('job-b', id, 'Enter'),
      () => service.copy('job-b', id),
      () => service.cut('job-b', id),
      () => service.paste('job-b', id),
      () => service.clipboardSet('job-b', id, { 'text/plain': 'x' }),
      () => service.clipboardGet('job-b', id),
      () => service.screenshot('job-b', id),
      () => service.setViewport('job-b', id, { width: 390, height: 844 }),
      () => service.close('job-b', id),
    ];
    for (const attempt of attempts) expect(attempt).toThrow(notOwned);

    expect(contents.debugger.sendCommand).not.toHaveBeenCalled();
    expect(tabs.destroyed).toEqual([]);
    expect(await service.clipboardGet('job-a', id)).toEqual({ 'text/plain': 'A only' });
    expect(service.list('job-b')).toEqual([]);
  });

  // Story: S5 each agent lists only its own surfaces
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: list leaking another agent's surface ids or file paths
  it('list returns only the caller\'s surfaces', async() => {
    const { service } = build();
    const a = await service.open('job-a', TARGET);
    const b = await service.open('job-b', { ...TARGET, fileId: 'file-2', path: 'Projects/qa/budget.xlsx' });

    expect(service.list('job-a').map(s => s.surface_id)).toEqual([a.surface_id]);
    expect(service.list('job-b')).toEqual([expect.objectContaining({ surface_id: b.surface_id, file_id: 'file-2', path: 'Projects/qa/budget.xlsx' })]);
  });

  // Story: S5 the owner can drive its own surface
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: custody check refusing the legitimate owner
  it('the owner can read and type', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a', TARGET) as { surface_id: string };
    expect(await service.read('job-a', id)).toMatchObject({ title: 'plan.md' });
    await service.type('job-a', id, 'ok');
    expect(tabs.contents.get(id)!.debugger.sendCommand).toHaveBeenCalledWith('Input.insertText', { text: 'ok' });
  });

  it.each(['', '   ', 'unknown-id', 42])('refuses surface id %j', async(id) => {
    const { service } = build();
    await service.open('job-a', TARGET);
    expect(() => service.read('job-a', id as any)).toThrow(/surface_id is required|not found or not owned/);
  });

  // Story: S5 a surface whose window closed is no longer operable
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: input sent into a surface whose owner window was destroyed
  it('refuses operations once the owner window is destroyed', async() => {
    const { service } = build();
    const { surface_id: id } = await service.open('job-a', TARGET) as { surface_id: string };
    harness.owner.isDestroyed.mockReturnValue(true);
    expect(() => service.read('job-a', id)).toThrow(/not found or not owned/);
  });
});

describe('files_surface close and cleanup', () => {
  // Story: S5 the owner closes its surface and it is fully torn down
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: close leaving the renderer alive, the debugger attached, or the id still operable
  it('close destroys the renderer, detaches the debugger, and the id stops working', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a', TARGET) as { surface_id: string };
    const contents = tabs.contents.get(id)!;

    expect(service.close('job-a', id)).toEqual({ closed: true, surface_id: id });
    expect(tabs.destroyed).toEqual([id]);
    expect(contents.debugger.detach).toHaveBeenCalledTimes(1);
    expect(() => service.read('job-a', id)).toThrow(/not found or not owned/);
    expect(() => service.close('job-a', id)).toThrow(/not found or not owned/);
    expect(service.list('job-a')).toEqual([]);
  });

  // Story: S5 a renderer that dies on its own is forgotten
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a destroyed renderer kept in the surface map forever
  it('forgets a surface whose renderer is destroyed', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a', TARGET) as { surface_id: string };
    const contents = tabs.contents.get(id)!;
    contents.destroyed = true;
    contents.emit('destroyed');
    expect(service.list('job-a')).toEqual([]);
  });

  // Story: S1/S5 abandoned surfaces close themselves after 30 idle minutes
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: hidden renderers living forever (memory leak), or activity not extending the idle deadline
  it('closes a surface after 30 idle minutes, and each operation restarts the clock', async() => {
    vi.useFakeTimers();
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a', TARGET) as { surface_id: string };

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    await service.read('job-a', id);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(tabs.destroyed).toEqual([]);
    expect(service.list('job-a')).toHaveLength(1);

    // list() also counts as activity; wait the full window after the last touch.
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(tabs.destroyed).toEqual([id]);
    expect(() => service.read('job-a', id)).toThrow(/not found or not owned/);
  });

  // Story: S1 quitting the app leaves no hidden renderers
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: will-quit not closing every caller's surfaces
  it('closes every caller\'s surface on will-quit', async() => {
    const { service, tabs } = build();
    const a = await service.open('job-a', TARGET);
    const b = await service.open('job-b', TARGET);
    for (const handler of harness.quitHandlers) handler();
    expect(tabs.destroyed.sort()).toEqual([a.surface_id, b.surface_id].sort());
    expect(service.list('job-a')).toEqual([]);
    expect(service.list('job-b')).toEqual([]);
  });
});
