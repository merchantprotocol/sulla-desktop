// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for hidden real-Files surface lifetimes and custody (QA path epic, PRs #5030 + #5040):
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

import { AgentScreenshotCapture } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { DesktopTabScreenshotStore } from '@pkg/main/desktopTabs/DesktopTabScreenshotStore';

import { FilesSurfaceService } from '@pkg/main/filesSurface/FilesSurfaceService';

/** Electron's default session: shared by every internal tab, including hidden Files surfaces. */
class FakeSession {
  requestHandler?: (requester: unknown, permission: string, callback: (granted: boolean) => void) => void;
  checkHandler?: (requester: unknown, permission: string) => boolean;
  setPermissionRequestHandler = vi.fn((handler: FakeSession['requestHandler']) => { this.requestHandler = handler; });
  setPermissionCheckHandler = vi.fn((handler: FakeSession['checkHandler']) => { this.checkHandler = handler; });
  readonly sessionListeners = new Map<string, Array<(...args: any[]) => void>>();
  on = vi.fn((event: string, listener: (...args: any[]) => void) => { this.sessionListeners.set(event, [...(this.sessionListeners.get(event) ?? []), listener]); return this; });
  emit(event: string, ...args: any[]) { for (const listener of this.sessionListeners.get(event) ?? []) listener(...args); }
  /** What a permission request resolves to; Electron grants every request when no handler is installed. */
  request(requester: unknown, permission: string): boolean {
    if (!this.requestHandler) return true;
    let granted: boolean | undefined;
    this.requestHandler(requester, permission, value => { granted = value; });
    return granted!;
  }
  check(requester: unknown, permission: string): boolean { return this.checkHandler ? this.checkHandler(requester, permission) : true; }
}
const defaultSession = new FakeSession();

class FakeContents {
  readonly session = defaultSession;
  readonly page = { clipboard: {} as Record<string, string> };
  destroyed = false;
  attached = false;
  editorState: unknown = { state: 'ready' };
  readonly listeners = new Map<string, Array<() => void>>();
  readonly debugger = {
    isAttached: () => this.attached,
    attach: vi.fn(() => { this.attached = true; }),
    detach: vi.fn(() => { this.attached = false; }),
    sendCommand: vi.fn(async() => ({})),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  isDestroyed() { return this.destroyed; }
  isCrashed() { return false; }
  isLoading() { return false; }
  isLoadingMainFrame() { return false; }
  url = '';
  getURL() { return this.url; }
  getOSProcessId() { return 7; }
  enableDeviceEmulation() {}
  disableDeviceEmulation() {}
  on(event: string, listener: () => void) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this; }
  once(event: string, listener: () => void) { return this.on(event, listener); }
  removeListener(event: string, listener: () => void) { this.listeners.set(event, (this.listeners.get(event) ?? []).filter(item => item !== listener)); return this; }
  emit(event: string) { for (const listener of this.listeners.get(event) ?? []) listener(); }
  async executeJavaScript(script: string) {
    if (script.startsWith('(function')) return undefined; // the real safety shim injection
    if (script.includes('MutationObserver')) return this.editorState;
    const write = /state\.clipboard = (\{.*\});/u.exec(script);
    if (write) { this.page.clipboard = JSON.parse(write[1]); return undefined; }
    if (script.trim() === 'window.__sullaFilesSurfaceState?.clipboard ?? {}') return { ...this.page.clipboard };
    if (script.includes('return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement')) return true;
    if (script.includes('__sullaFilesSurfaceState')) return undefined;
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
  setAgentFilesSurfaceBounds = vi.fn();
  startAgentFilesSurface = vi.fn((id: string) => { const contents = this.contents.get(id)!; contents.url = `app://./agent.html?tabHost=1&tabId=${ id }&windowKey=main`; contents.emit('did-finish-load'); });
  documentFileForAgentFilesSurface = vi.fn(() => null);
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
    const opened = await service.open('job-a#0', TARGET);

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
    const opened = await service.open('job-a#0', TARGET, { width: 390, height: 844 });
    expect(opened.viewport).toEqual({ width: 390, height: 844 });
    expect(tabs.created[0].viewport).toEqual({ width: 390, height: 844 });
  });

  // Story: S1 invalid requests never create a renderer
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a hidden renderer leaked for an anonymous caller, unresolved file, bad viewport, or missing window
  it.each([
    ['empty caller', '  ', TARGET, undefined, /caller identity is missing/],
    ['unresolved file', 'job-a#0', { ...TARGET, collectionId: '' }, undefined, /resolved document file/],
    ['bad viewport', 'job-a#0', TARGET, { width: 200, height: 900 }, /viewport requires integer width/],
  ])('refuses %s before creating a surface', async(_label, caller, target, viewport, error) => {
    const { service, tabs } = build();
    await expect(service.open(caller as string, target as any, viewport as any)).rejects.toThrow(error as RegExp);
    expect(tabs.createAgentFilesSurface).not.toHaveBeenCalled();
  });

  it('refuses when the main window is missing or unregistered', async() => {
    const { service, tabs } = build();
    harness.windowKey = null;
    await expect(service.open('job-a#0', TARGET)).rejects.toThrow(/not registered/);
    harness.owner = null;
    await expect(service.open('job-a#0', TARGET)).rejects.toThrow(/not available/);
    expect(tabs.createAgentFilesSurface).not.toHaveBeenCalled();
  });

  // Story: S1 a file the real editor cannot load does not leave a hidden renderer behind
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a failed open leaking an orphaned off-screen renderer and a listed surface
  it('destroys the renderer and forgets the surface when the editor fails to load', async() => {
    const { service, tabs } = build();
    tabs.nextEditorState = { state: 'error', message: 'Unsupported file' };
    await expect(service.open('job-a#0', TARGET)).rejects.toThrow(/Unsupported file/);
    expect(tabs.destroyed).toEqual([tabs.created[0].tabId]);
    expect(service.list('job-a#0')).toEqual([]);
  });
});

describe('files_surface custody', () => {
  // Story: S5 only the opening agent can operate or close a surface
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: another agent reading, typing into, screenshotting, copying from, or closing someone else's surface
  it('every operation from another caller is refused as "not found or not owned" and changes nothing', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    const contents = tabs.contents.get(id)!;
    contents.debugger.sendCommand.mockClear();
    await service.clipboardSet('job-a#0', id, { 'text/plain': 'A only' });
    const notOwned = 'Files surface not found or not owned by this caller';

    const attempts: Array<() => unknown> = [
      () => service.read('job-b#0', id),
      () => service.click('job-b#0', id, undefined, 5, 5),
      () => service.hover('job-b#0', id, undefined, 5, 5),
      () => service.type('job-b#0', id, 'intruder'),
      () => service.press('job-b#0', id, 'Enter'),
      () => service.copy('job-b#0', id),
      () => service.cut('job-b#0', id),
      () => service.paste('job-b#0', id),
      () => service.clipboardSet('job-b#0', id, { 'text/plain': 'x' }),
      () => service.clipboardGet('job-b#0', id),
      () => service.screenshot('job-b#0', id),
      () => service.setViewport('job-b#0', id, { width: 390, height: 844 }),
      () => service.setValue('job-b#0', id, 'select', 'a'),
      () => service.dialogs('job-b#0', id),
      () => service.setConfirmDefault('job-b#0', id, true),
      () => service.close('job-b#0', id),
    ];
    for (const attempt of attempts) expect(attempt).toThrow(notOwned);
    // A sibling task in the same job is a different caller, and so is the bare job id.
    expect(() => service.read('job-a#1', id)).toThrow(notOwned);
    expect(() => service.close('job-a#1', id)).toThrow(notOwned);
    expect(() => service.type('job-a', id, 'x')).toThrow(notOwned);

    expect(contents.debugger.sendCommand).not.toHaveBeenCalled();
    expect(tabs.destroyed).toEqual([]);
    expect(await service.clipboardGet('job-a#0', id)).toEqual({ 'text/plain': 'A only' });
    expect(service.list('job-b#0')).toEqual([]);
  });

  // Story: S5 each agent lists only its own surfaces
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: list leaking another agent's surface ids or file paths
  it('list returns only the caller\'s surfaces', async() => {
    const { service } = build();
    const a = await service.open('job-a#0', TARGET);
    const b = await service.open('job-b#0', { ...TARGET, fileId: 'file-2', path: 'Projects/qa/budget.xlsx' });

    expect(service.list('job-a#0').map(s => s.surface_id)).toEqual([a.surface_id]);
    expect(service.list('job-b#0')).toEqual([expect.objectContaining({ surface_id: b.surface_id, file_id: 'file-2', path: 'Projects/qa/budget.xlsx' })]);
  });

  // Story: S5 the owner can drive its own surface
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: custody check refusing the legitimate owner
  it('the owner can read and type', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    expect(await service.read('job-a#0', id)).toMatchObject({ title: 'plan.md' });
    await service.type('job-a#0', id, 'ok');
    expect(tabs.contents.get(id)!.debugger.sendCommand).toHaveBeenCalledWith('Input.insertText', { text: 'ok' }, undefined);
  });

  it.each(['', '   ', 'unknown-id', 42])('refuses surface id %j', async(id) => {
    const { service } = build();
    await service.open('job-a#0', TARGET);
    expect(() => service.read('job-a#0', id as any)).toThrow(/surface_id is required|not found or not owned/);
  });

  // Story: S5 a surface whose window closed is no longer operable
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: input sent into a surface whose owner window was destroyed
  it('refuses operations once the owner window is destroyed', async() => {
    const { service } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    harness.owner.isDestroyed.mockReturnValue(true);
    expect(() => service.read('job-a#0', id)).toThrow(/not found or not owned/);
  });
});

describe('files_surface close and cleanup', () => {
  // Story: S5 the owner closes its surface and it is fully torn down
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: close leaving the renderer alive, the debugger attached, or the id still operable
  it('close destroys the renderer, detaches the debugger, and the id stops working', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    const contents = tabs.contents.get(id)!;

    expect(service.close('job-a#0', id)).toEqual({ closed: true, surface_id: id });
    expect(tabs.destroyed).toEqual([id]);
    expect(contents.debugger.detach).toHaveBeenCalledTimes(1);
    expect(() => service.read('job-a#0', id)).toThrow(/not found or not owned/);
    expect(() => service.close('job-a#0', id)).toThrow(/not found or not owned/);
    expect(service.list('job-a#0')).toEqual([]);
  });

  // Story: S5 a renderer that dies on its own is forgotten
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a destroyed renderer kept in the surface map forever
  it('forgets a surface whose renderer is destroyed', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    const contents = tabs.contents.get(id)!;
    contents.destroyed = true;
    contents.emit('destroyed');
    expect(service.list('job-a#0')).toEqual([]);
  });

  // Story: S1/S5 abandoned surfaces close themselves after 30 idle minutes
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: hidden renderers living forever (memory leak), or activity not extending the idle deadline
  it('closes a surface after 30 idle minutes, and each operation restarts the clock', async() => {
    vi.useFakeTimers();
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    await service.read('job-a#0', id);
    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(tabs.destroyed).toEqual([]);
    expect(service.list('job-a#0')).toHaveLength(1);

    // list() also counts as activity; wait the full window after the last touch.
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(tabs.destroyed).toEqual([id]);
    expect(() => service.read('job-a#0', id)).toThrow(/not found or not owned/);
  });

  // Story: S1 quitting the app leaves no hidden renderers
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: will-quit not closing every caller's surfaces
  it('closes every caller\'s surface on will-quit', async() => {
    const { service, tabs } = build();
    const a = await service.open('job-a#0', TARGET);
    const b = await service.open('job-b#0', TARGET);
    for (const handler of harness.quitHandlers) handler();
    expect(tabs.destroyed.sort()).toEqual([a.surface_id, b.surface_id].sort());
    expect(service.list('job-a#0')).toEqual([]);
    expect(service.list('job-b#0')).toEqual([]);
  });
});

describe('files_surface per-task identity and limits', () => {
  // Story: S5 a finished task's surfaces close with it, and only its own
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040): caller identity is jobId#taskIndex
  // Catches: one task ending closing a sibling task's surfaces, or leaving its own renderers alive
  it('closeCaller closes only that task\'s surfaces', async() => {
    const { service, tabs } = build();
    const mine = await service.open('job-a#0', TARGET);
    const sibling = await service.open('job-a#1', TARGET);

    expect(service.closeCaller('job-a#0')).toBe(1);
    expect(tabs.destroyed).toEqual([mine.surface_id]);
    expect(service.list('job-a#1').map(s => s.surface_id)).toEqual([sibling.surface_id]);
    expect(service.closeCaller('   ')).toBe(0);
  });

  // Story: S1 agents cannot exhaust the desktop with hidden renderers
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: unbounded hidden renderers per caller (3) or per desktop (8)
  it('caps surfaces at 3 per caller and 8 per desktop, before creating a renderer', async() => {
    const { service, tabs } = build();
    for (let i = 0; i < 3; i++) await service.open('job-a#0', TARGET);
    await expect(service.open('job-a#0', TARGET)).rejects.toThrow(/at most 3 Files surfaces/);
    for (let i = 0; i < 5; i++) await service.open(`job-${ i }#0`, TARGET);
    await expect(service.open('job-z#0', TARGET)).rejects.toThrow(/at most 8 Files surfaces/);
    expect(tabs.createAgentFilesSurface).toHaveBeenCalledTimes(8);
  });
});

describe('files_surface permissions', () => {
  beforeEach(() => {
    defaultSession.requestHandler = undefined;
    defaultSession.checkHandler = undefined;
  });

  // Story: S3 the hidden surface can never read the human's system clipboard
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: clipboard-read / clipboard-sanitized-write granted to the hidden surface renderer
  it('denies clipboard permissions to the surface renderer', async() => {
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    const surface = tabs.contents.get(id)!;
    expect(defaultSession.request(surface, 'clipboard-read')).toBe(false);
    expect(defaultSession.request(surface, 'clipboard-sanitized-write')).toBe(false);
    expect(defaultSession.check(surface, 'clipboard-read')).toBe(false);
  });

  // Story: S1 opening a hidden surface must not change anything for the human's own tabs
  // Asked: 2026-12-31 · Source: QA path unit-test finding on epic 16e01950 (surface guard installed on the shared default session)
  // Catches: the first files_surface_open denying microphone/camera to Capture Studio and voice for the rest of the session
  it('leaves permission decisions for other renderers on the shared session unchanged', async() => {
    const { service } = build();
    const humanTab = new FakeContents();
    const before = { media: defaultSession.request(humanTab, 'media'), check: defaultSession.check(humanTab, 'media') };

    await service.open('job-a#0', TARGET);

    expect(defaultSession.request(humanTab, 'media')).toBe(before.media);
    expect(defaultSession.check(humanTab, 'media')).toBe(before.check);
  });
});

describe('files_surface downloads', () => {
  beforeEach(() => { defaultSession.sessionListeners.clear(); });

  function download(filename = 'report.xlsx') {
    return { event: { preventDefault: vi.fn() }, item: { cancel: vi.fn(), getFilename: () => filename } };
  }

  // Story: S1 the hidden surface can never save a file to the human's disk or open a native Save panel
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): will-download leak
  // Catches: a page-triggered download in the hidden surface writing to ~/Downloads or popping a native Save dialog
  it('cancels a download started by the surface renderer and records it as a refused dialog', async() => {
    // risk: irreversible side effect (file written outside Sulla Files)
    const { service, tabs } = build();
    const { surface_id: id } = await service.open('job-a#0', TARGET) as { surface_id: string };
    const surface = tabs.contents.get(id)!;
    const scripts = vi.spyOn(surface, 'executeJavaScript');
    const { event, item } = download();

    defaultSession.emit('will-download', event, item, surface);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(item.cancel).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(scripts.mock.calls.some(([script]) => String(script).includes('"type":"download"') && String(script).includes('report.xlsx'))).toBe(true));
  });

  // Story: S1 opening a hidden surface must not change anything for the human's own tabs
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): will-download leak
  // Catches: the surface guard on the shared default session cancelling the human's own downloads
  it('leaves downloads from every other renderer untouched', async() => {
    // risk: data loss (human download silently cancelled)
    const { service } = build();
    await service.open('job-a#0', TARGET);
    const humanTab = new FakeContents();
    const { event, item } = download();

    defaultSession.emit('will-download', event, item, humanTab);
    defaultSession.emit('will-download', event, item, undefined);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(item.cancel).not.toHaveBeenCalled();
  });
});

describe('pending surface slots', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: half-initialized surfaces being listed or bypassing caller limits
  it('hides pending opens and counts them toward the caller cap, then frees cancelled slots', async() => {
    const { service, tabs } = build();
    tabs.startAgentFilesSurface.mockImplementation(() => {});
    const pending = Array.from({ length: 3 }, () => service.open('pending#0', TARGET));
    const outcomes = Promise.allSettled(pending);
    await Promise.resolve(); await Promise.resolve();
    expect(service.list('pending#0')).toEqual([]);
    await expect(service.open('pending#0', TARGET)).rejects.toThrow(/at most 3/);
    expect(service.closeCaller('pending#0')).toBe(3);
    for (const contents of tabs.contents.values()) contents.emit('destroyed');
    expect((await outcomes).every(result => result.status === 'rejected')).toBe(true);
    expect(new Set(tabs.destroyed).size).toBe(3);
    tabs.startAgentFilesSurface.mockImplementation((id: string) => {
      const c = tabs.contents.get(id)!;
      c.url = `app://./agent.html?tabHost=1&tabId=${ id }`;
      c.emit('did-finish-load');
    });
    await expect(service.open('pending#0', TARGET)).resolves.toMatchObject({ hidden: true });
    service.closeCaller('pending#0');
  });
});

describe('initialization deadlines and global capacity', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: pending opens bypassing the desktop-wide renderer cap
  it('counts eight pending opens across callers toward the global cap', async() => {
    const { service, tabs } = build();
    tabs.startAgentFilesSurface.mockImplementation(() => {});
    const pending = Array.from({ length: 8 }, (_, i) => service.open(`global-${i}`, TARGET));
    const settled = Promise.allSettled(pending);
    await Promise.resolve(); await Promise.resolve();
    await expect(service.open('ninth', TARGET)).rejects.toThrow(/at most 8/);
    for (let i = 0; i < 8; i++) service.closeCaller(`global-${i}`);
    for (const c of tabs.contents.values()) c.emit('destroyed');
    expect((await settled).every(r => r.status === 'rejected')).toBe(true);
    expect(new Set(tabs.destroyed).size).toBe(8);
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: separate load/readiness timeouts accumulating beyond the overall deadline
  it('destroys an open at its 45-second total deadline and releases its slot', async() => {
    vi.useFakeTimers();
    const { service, tabs } = build();
    tabs.startAgentFilesSurface.mockImplementation(() => {});
    tabs.nextEditorState = new Promise(() => {});
    const opening = service.open('deadline', TARGET);
    const rejection = expect(opening).rejects.toThrow(/Timed out initializing/);
    await vi.advanceTimersByTimeAsync(20000);
    const id = tabs.created[0].tabId;
    const c = tabs.contents.get(id)!;
    c.url = `app://./agent.html?tabHost=1&tabId=${id}`;
    c.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(25001);
    await rejection;
    expect(tabs.destroyed).toContain(id);
    expect(service.list('deadline')).toEqual([]);
    expect(service.closeCaller('deadline')).toBe(0);
    await vi.advanceTimersByTimeAsync(10000);
  });
});

// Story: Jonathon can screenshot a requested viewport without concurrent resize changing its capture
// Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, atomic screenshot(viewport)
// Catches: the service splitting resize and capture into two separately queued operations
it('keeps service screenshot viewport atomic with concurrent setViewport', async() => {
  const placements: unknown[] = [];
  const capture = vi.spyOn(AgentScreenshotCapture.prototype, 'capture').mockImplementation(async(_contents, place) => {
    placements.push(place().parkedViewport);
    return { base64: Buffer.from('synthetic-png').toString('base64') } as any;
  });
  const save = vi.spyOn(DesktopTabScreenshotStore.prototype, 'savePng').mockResolvedValue({ path: '/synthetic/screenshot.png', bytes: 13 } as any);
  const { service } = build();
  try {
    const { surface_id: id } = await service.open('capture', TARGET) as { surface_id: string };
    await Promise.all([
      service.screenshot('capture', id, { width: 390, height: 844 }),
      service.setViewport('capture', id, { width: 800, height: 600 }),
    ]);
    expect(placements).toEqual([{ width: 390, height: 844 }]);
  } finally {
    service.closeCaller('capture');
    capture.mockRestore();
    save.mockRestore();
  }
});
