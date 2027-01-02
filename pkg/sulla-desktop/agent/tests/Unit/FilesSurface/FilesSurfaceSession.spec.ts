// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for one hidden real-Files editor surface (QA path epic, PRs #5030 + #5040): agents drive the
// real document/spreadsheet editor with real CDP input, a private clipboard, and screenshots.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The system clipboard must never be touched by a surface; spy on every Electron clipboard entry point.
const systemClipboard = vi.hoisted(() => ({
  readText: vi.fn(), writeText: vi.fn(), readHTML: vi.fn(), writeHTML: vi.fn(), write: vi.fn(), read: vi.fn(), clear: vi.fn(),
}));
const display = vi.hoisted(() => ({ getDisplayMatching: vi.fn(() => ({ scaleFactor: 2 })) }));
vi.mock('electron', () => ({ screen: display, clipboard: systemClipboard, nativeImage: {}, default: { clipboard: systemClipboard } }));

import { AgentViewportPolicy } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { FilesSurfaceSession } from '@pkg/main/filesSurface/FilesSurfaceSession';

type Command = { method: string; params: any };
type Listener = (...args: any[]) => void;

class Emitter {
  readonly listeners = new Map<string, Listener[]>();
  on(event: string, listener: Listener) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this; }
  once(event: string, listener: Listener) { return this.on(event, listener); }
  removeListener(event: string, listener: Listener) { this.listeners.set(event, (this.listeners.get(event) ?? []).filter(item => item !== listener)); return this; }
  emit(event: string, ...args: any[]) { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
}

/** Stand-in for the hidden renderer: records CDP traffic and emulates the page-side surface state. */
class FakeSurfaceContents extends Emitter {
  readonly commands: Command[] = [];
  readonly scripts: string[] = [];
  readonly page = { clipboard: {} as Record<string, string>, confirmDefault: false };
  destroyed = false;
  attached = false;
  emulated: any[] = [];
  /** Answers for "does the focused element accept text?"; the last value repeats. */
  editableFocus: boolean[] = [true];
  /** Page-script answers, matched by a substring of the script. */
  answers: Array<{ match: string; value: unknown }> = [{ match: 'MutationObserver', value: { state: 'ready' } }];

  readonly debugger = Object.assign(new Emitter(), {
    isAttached: () => this.attached,
    attach: vi.fn(() => { this.attached = true; }),
    detach: vi.fn(() => { this.attached = false; }),
    sendCommand: vi.fn(async(method: string, params: any = {}) => { this.commands.push({ method, params }); return {}; }),
  });

  isDestroyed() { return this.destroyed; }
  isCrashed() { return false; }
  isLoading() { return false; }
  isLoadingMainFrame() { return false; }
  url = '';
  getURL() { return this.url; }
  getOSProcessId() { return this.url ? 42 : 0; }
  enableDeviceEmulation(params: any) { this.emulated.push(params); }
  disableDeviceEmulation() { this.emulated.push('cleared'); }
  async executeJavaScript(script: string) {
    this.scripts.push(script);
    const write = /state\.clipboard = (\{.*\});/u.exec(script);
    if (write) { this.page.clipboard = JSON.parse(write[1]); return undefined; }
    if (script.trim() === 'window.__sullaFilesSurfaceState?.clipboard ?? {}') return { ...this.page.clipboard };
    if (script.includes('return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement')) {
      return this.editableFocus.length > 1 ? this.editableFocus.shift() : this.editableFocus[0];
    }
    const confirm = /confirmDefault = (true|false)/u.exec(script);
    if (confirm) { this.page.confirmDefault = confirm[1] === 'true'; return undefined; }
    return this.answers.find(answer => script.includes(answer.match))?.value;
  }
  /** Key events without the macOS-only editing `commands` hint, so specs are platform independent. */
  keyEvents() {
    return this.commands.filter(c => c.method === 'Input.dispatchKeyEvent').map(({ params: { commands: _commands, ...rest } }) => rest);
  }
}

class FakeScreenshots {
  readonly placements: any[] = [];
  async capture(_contents: unknown, place: (once?: any) => any) {
    const placement = place(undefined);
    this.placements.push(placement);
    return { base64: Buffer.from('png-bytes').toString('base64'), metadata: { viewport: placement.parkedViewport } };
  }
}

function build(viewport = { width: 1440, height: 900 }) {
  const contents = new FakeSurfaceContents();
  const owner = { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }), isDestroyed: vi.fn(() => false), focus: vi.fn(), show: vi.fn() };
  const tabManager = { setAgentFilesSurfaceBounds: vi.fn(), documentFileForAgentFilesSurface: vi.fn(() => undefined), startAgentFilesSurface: vi.fn(() => { contents.url = 'app://./agent.html?tabHost=1&tabId=surface-1&windowKey=main'; contents.emit('did-finish-load'); }) };
  const screenshots = new FakeScreenshots();
  const screenshotStore = { savePng: vi.fn(async(png: Buffer) => ({ path: '/home/u/sulla/artifacts/screenshots/ss_1.png', bytes: png.length })) };
  const shim = { install: vi.fn(async() => undefined), installCdpGuards: vi.fn(async() => undefined), removeCdpGuards: vi.fn() };
  const terminated = vi.fn();
  const session = new FilesSurfaceSession({
    id: 'surface-1', callerId: 'job-a#0', documentFile: { fileId: 'file-1', path: 'Projects/qa/plan.md', collectionId: 'collection-1' },
    owner: owner as any, contents: contents as any, tabManager: tabManager as any,
    viewports: new AgentViewportPolicy(), emulation: new ParkedViewportEmulation(),
    screenshots: screenshots as any, screenshotStore: screenshotStore as any, shim: shim as any,
    viewport, confirmDefault: false, onTerminated: terminated,
  });
  return { session, contents, owner, tabManager, screenshots, screenshotStore, shim, terminated };
}

async function ready(viewport?: { width: number; height: number }) {
  const harness = build(viewport);
  await harness.session.initialize();
  harness.contents.commands.length = 0;
  harness.contents.scripts.length = 0;
  return harness;
}

beforeEach(() => { for (const spy of Object.values(systemClipboard)) spy.mockReset(); display.getDisplayMatching.mockReset().mockReturnValue({ scaleFactor: 2 }); });

describe('FilesSurfaceSession startup', () => {
  // Story: S1 an agent can open a real Files document in a hidden surface without focusing any window
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the surface parked on-screen, focus emulation missing (keys ignored while unfocused), or the window focused
  it('waits for the real editor, enables focus emulation, and parks the surface off-screen without focusing the window', async() => {
    const { session, contents, owner, tabManager } = build();
    await session.initialize();

    expect(contents.debugger.attach).toHaveBeenCalledWith('1.3');
    expect(contents.commands).toContainEqual({ method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } });
    expect(tabManager.setAgentFilesSurfaceBounds).toHaveBeenLastCalledWith(owner, 'surface-1', { x: -1540, y: 0, width: 1440, height: 900 });
    expect(owner.focus).not.toHaveBeenCalled();
    expect(owner.show).not.toHaveBeenCalled();
    expect(session.fileId).toBe('file-1');
  });

  // Story: S1/S3 the dialog/clipboard safety shim is in place before the agent can drive the editor
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040); PO brief "QA path"
  // Catches: the editor reported ready (and accepting input) before alert/confirm/navigator.clipboard are blocked
  it('installs the safety shim before waiting for the editor, and reinstalls it after every reload', async() => {
    const { session, contents, shim } = build();
    const order: string[] = [];
    shim.install.mockImplementation(async() => { order.push('shim'); });
    const answer = contents.answers[0];
    contents.answers = [{ match: 'MutationObserver', get value() { order.push('editor-ready'); return answer.value; } } as any];

    await session.initialize();
    expect(order).toEqual(['shim', 'editor-ready']);

    contents.emit('did-finish-load');
    await vi.waitFor(() => expect(shim.install).toHaveBeenCalledTimes(2));
  });

  // Story: S1 a detached debugger is re-attached so input keeps reaching the hidden surface
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: DevTools/another tool detaching the debugger and every later click/type silently going nowhere
  it('re-attaches the debugger and the shim when the debugger detaches', async() => {
    const { contents, shim } = await ready();
    contents.attached = false;
    contents.debugger.emit('detach');
    await vi.waitFor(() => expect(contents.debugger.attach).toHaveBeenCalledTimes(2));
    expect(shim.install).toHaveBeenCalledTimes(2);
  });

  // Story: S1 the agent learns when the real editor could not load the file
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an editor error screen reported as a ready surface the agent then types into
  it('rejects with the editor error text when the real Files editor shows an error state', async() => {
    const { session, contents } = build();
    contents.answers = [{ match: 'MutationObserver', value: { state: 'error', message: 'File is locked' } }];
    await expect(session.initialize()).rejects.toThrow('The real Files editor failed to load: File is locked');
  });

  // Story: S1 a surface whose renderer never becomes ready fails instead of hanging the agent
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a timed-out editor treated as ready
  it('rejects when the editor never reports ready', async() => {
    const { session, contents } = build();
    contents.answers = [{ match: 'MutationObserver', value: { state: 'timeout' } }];
    await expect(session.initialize()).rejects.toThrow(/Timed out waiting for the real Files/);
  });
});

describe('FilesSurfaceSession keyboard input', () => {
  // Story: S2 the agent can type multi-line text and the editor sees real Enter keys
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: newlines inserted as literal text (no list conversion / new paragraph), CRLF producing double Enters
  it('type() inserts each line and sends a real Enter key between lines, normalizing CRLF', async() => {
    const { session, contents } = await ready();
    const result = await session.type('- one\r\ntwo\n\nthree');

    expect(result).toEqual({ characters: 17 });
    const sequence = contents.commands.map(c => c.method === 'Input.insertText' ? `text:${ c.params.text }` : `${ c.params.type }:${ c.params.key }`);
    expect(sequence).toEqual([
      'text:- one', 'keyDown:Enter', 'keyUp:Enter',
      'text:two', 'keyDown:Enter', 'keyUp:Enter',
      'keyDown:Enter', 'keyUp:Enter',
      'text:three',
    ]);
  });

  // Story: S2 typing into a spreadsheet grid starts cell editing with a real key, then inserts the rest
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: insertText sent to a non-editable grid cell (dropped), or every character sent twice
  it('sends the first character as a real key when nothing editable is focused, then inserts the rest once editing starts', async() => {
    const { session, contents } = await ready();
    contents.editableFocus = [false, true, true];
    await session.type('42\nok');

    const sequence = contents.commands.map(c => c.method === 'Input.insertText' ? `text:${ c.params.text }` : `${ c.params.type }:${ c.params.key }`);
    expect(sequence).toEqual(['keyDown:4', 'keyUp:4', 'text:2', 'keyDown:Enter', 'keyUp:Enter', 'text:ok']);
  });

  // Story: S2 bad typing input is refused instead of silently dropped
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: non-string or oversized text sent to the renderer
  it('refuses non-string and oversized text without sending input', async() => {
    const { session, contents } = await ready();
    await expect(session.type(42 as any)).rejects.toThrow(/text must be a string/);
    await expect(session.type('x'.repeat(100_001))).rejects.toThrow(/100,000/);
    expect(contents.commands).toEqual([]);
  });

  // Story: S2 Tab and Shift+Tab reach the editor (table cell / list indent navigation)
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: Shift+Tab sent without the CDP shift bit (8), so it indents instead of outdenting
  it('press Tab and Shift+Tab sends keyDown/keyUp with the right CDP modifier mask and virtual key', async() => {
    const { session, contents } = await ready();
    await session.press('Tab');
    await session.press('tab', { shift: true });

    expect(contents.keyEvents()).toEqual([
      { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: 0, windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
      { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers: 0, windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
      { type: 'keyDown', key: 'Tab', code: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
      { type: 'keyUp', key: 'Tab', code: 'Tab', modifiers: 8, windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
    ]);
  });

  // Story: S2 editor shortcuts reach the editor with the right CDP modifier mask (alt=1 ctrl=2 meta=4 shift=8)
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: wrong modifier bits, or a modified shortcut typing its letter into the document (text on the key event)
  it.each([
    ['b', { ctrl: true }, 2],
    ['b', { meta: true }, 4],
    ['z', { meta: true, shift: true }, 12],
    ['ArrowLeft', { alt: true }, 1],
    ['ArrowRight', { alt: true, ctrl: true }, 3],
    ['Backspace', { alt: true, shift: true }, 9],
  ])('press %s with %j sends a rawKeyDown/keyUp pair with CDP mask %i and no text', async(key, modifiers, mask) => {
    const { session, contents } = await ready();
    expect(await session.press(key, modifiers)).toEqual({ pressed: key, modifiers });

    const events = contents.keyEvents();
    expect(events.map(event => [event.type, event.modifiers])).toEqual([['rawKeyDown', mask], ['keyUp', mask]]);
    expect(events.some(event => 'text' in event)).toBe(false);
  });

  // Story: S2 Shift+letter types the capital letter
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: Shift+b typing a lowercase b, or missing the shift bit
  it('press b with shift types "B" with mask 8', async() => {
    const { session, contents } = await ready();
    await session.press('b', { shift: true });
    expect(contents.keyEvents()).toEqual([
      { type: 'keyDown', key: 'B', code: 'KeyB', modifiers: 8, windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66, text: 'B', unmodifiedText: 'B' },
      { type: 'keyUp', key: 'B', code: 'KeyB', modifiers: 8, windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66 },
    ]);
  });

  // Story: S1/S5 the hidden surface cannot trigger app-level shortcuts that affect the human
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040): modifier shortcuts are allowlisted
  // Catches: an agent reloading/closing/quitting/printing via Cmd+R/W/Q/P, or Cmd+Ctrl and Alt+letter combos slipping through
  it.each([
    ['r', { meta: true }], ['r', { ctrl: true }], ['w', { meta: true }], ['q', { meta: true }], ['p', { ctrl: true }],
    ['Tab', { meta: true }], ['b', { meta: true, ctrl: true }], ['b', { alt: true }], ['v', { meta: true, alt: true }],
  ])('refuses shortcut %s with %j and sends nothing', async(key, modifiers) => {
    const { session, contents } = await ready();
    await expect(session.press(key, modifiers)).rejects.toThrow(/Refused shortcut/);
    expect(contents.commands).toEqual([]);
    expect(contents.scripts.some(script => script.includes('ClipboardEvent'))).toBe(false);
  });

  // Story: S2 Enter and special keys work; a plain letter types one character
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: Enter missing Chromium carriage-return text, Space missing its text, digits missing their code
  it('Enter carries carriage return, Space and digits type their text, Esc aliases Escape', async() => {
    const { session, contents } = await ready();
    await session.press('Enter');
    await session.press('space');
    await session.press('7');
    await session.press('Esc');

    expect(contents.keyEvents().map(e => `${ e.type }:${ e.key }:${ e.code }:${ e.windowsVirtualKeyCode }${ e.text !== undefined ? `:${ e.text }` : '' }`)).toEqual([
      'keyDown:Enter:Enter:13:\r', 'keyUp:Enter:Enter:13',
      'keyDown: :Space:32: ', 'keyUp: :Space:32',
      'keyDown:7:Digit7:55:7', 'keyUp:7:Digit7:55',
      'keyDown:Escape:Escape:27', 'keyUp:Escape:Escape:27',
    ]);
  });

  // Story: S2 unknown keys are refused with a clear error
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an unsupported key name silently sent as garbage to the editor
  it.each(['F13', '', '   ', 'x'.repeat(33)])('refuses unsupported key %j without input', async(key) => {
    const { session, contents } = await ready();
    await expect(session.press(key)).rejects.toThrow(/key/i);
    expect(contents.commands).toEqual([]);
  });
});

describe('FilesSurfaceSession pointer input', () => {
  // Story: S2 the agent can click and hover a real control by CSS selector
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: click missing press/release, hover clicking, or the selector not resolved to the element centre
  it('click resolves a selector to its centre and sends move, press, release; hover only moves', async() => {
    const { session, contents } = await ready();
    contents.answers.push({ match: 'querySelector(', value: { x: 120, y: 40 } });

    expect(await session.click('.toolbar [aria-label="Bold"]')).toEqual({ x: 120, y: 40, selector: '.toolbar [aria-label="Bold"]', clickCount: 1 });
    expect(contents.scripts.at(-1)).toContain(JSON.stringify('.toolbar [aria-label="Bold"]'));
    expect(contents.commands.map(c => [c.params.type, c.params.button ?? null, c.params.clickCount ?? null])).toEqual([
      ['mouseMoved', null, null], ['mousePressed', 'left', 1], ['mouseReleased', 'left', 1],
    ]);

    contents.commands.length = 0;
    await session.hover(undefined, 10, 20);
    expect(contents.commands).toEqual([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 20 } }]);
  });

  // Story: S2 double-click selects a word / enters a spreadsheet cell
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: clickCount ignored, or out-of-range counts accepted
  it('double-click sends clickCount 2 and refuses other counts', async() => {
    const { session, contents } = await ready();
    await session.click(undefined, 5, 5, 2);
    expect(contents.commands.filter(c => c.params.type !== 'mouseMoved').map(c => c.params.clickCount)).toEqual([2, 2]);
    contents.commands.length = 0;
    await expect(session.click(undefined, 5, 5, 3)).rejects.toThrow(/clickCount must be 1 or 2/);
    expect(contents.commands).toEqual([]);
  });

  // Story: S2 bad click targets fail loudly instead of clicking somewhere random
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: clicks outside the viewport, selector+coordinates together, or a missing element clicking (0,0)
  it('refuses missing elements, mixed targets, and out-of-viewport coordinates', async() => {
    const { session, contents } = await ready({ width: 390, height: 844 });
    contents.answers.push({ match: 'querySelector(', value: null });

    await expect(session.click('.missing')).rejects.toThrow('No visible element matched selector: .missing');
    await expect(session.click('.a', 1, 1)).rejects.toThrow(/either selector or x\/y/);
    await expect(session.click(undefined, 390, 10)).rejects.toThrow(/outside the current Files surface viewport/);
    await expect(session.hover(undefined, -1, 10)).rejects.toThrow(/outside/);
    await expect(session.click()).rejects.toThrow(/selector or finite x and y/);
    expect(contents.commands).toEqual([]);
  });
});

describe('FilesSurfaceSession private clipboard', () => {
  // Story: S3 Cut/Copy/Paste work inside the surface and never touch the system clipboard
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: Cmd+C/Cmd+V sent as keys (Chromium would use the human's system clipboard) or the Electron clipboard read/written
  it('Cmd+C captures editor data into the private clipboard and Cmd+V pastes it back, with no CDP keys and no system clipboard', async() => {
    const { session, contents } = await ready();
    contents.answers.push({ match: 'new ClipboardEvent("copy"', value: { data: { 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' }, defaultPrevented: true, target: 'div' } });
    contents.answers.push({ match: "new ClipboardEvent('paste'", value: { defaultPrevented: true, target: 'div', types: ['text/plain', 'text/html'] } });

    expect(await session.press('c', { meta: true })).toMatchObject({ copied: true, data: { 'text/plain': 'Hello' } });
    expect(await session.clipboardGet()).toEqual({ 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' });
    expect(contents.page.clipboard).toEqual({ 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' });
    expect(await session.press('V', { ctrl: true })).toMatchObject({ pasted: true, types: ['text/plain', 'text/html'] });

    const pasteScript = contents.scripts.find(script => script.includes("ClipboardEvent('paste'"))!;
    expect(pasteScript).toContain(JSON.stringify({ 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' }));
    expect(contents.keyEvents()).toEqual([]);
    for (const spy of Object.values(systemClipboard)) expect(spy).not.toHaveBeenCalled();
  });

  // Story: S3 a paste the editor ignored is reported as not handled
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the agent told "pasted" when no handler consumed the event
  it('reports pasted:false when the editor did not handle the paste event', async() => {
    const { session, contents } = await ready();
    contents.answers.push({ match: "new ClipboardEvent('paste'", value: { defaultPrevented: false, target: 'body', types: [] } });
    expect(await session.paste()).toMatchObject({ pasted: false, handled: false });
  });

  // Story: S3 cut replaces the private clipboard (not merging old data)
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: stale MIME types from an earlier copy pasted along with the cut text, or non-string data kept
  it('Cmd+X replaces the previous private clipboard contents and dispatches a cut event', async() => {
    const { session, contents } = await ready();
    await session.clipboardSet({ 'text/plain': 'old', 'text/html': '<i>old</i>' });
    contents.answers.push({ match: 'new ClipboardEvent("cut"', value: { data: { 'text/plain': 'moved', ignored: 5 }, defaultPrevented: true, target: 'div' } });

    expect(await session.press('x', { meta: true })).toMatchObject({ cut: true });
    expect(await session.clipboardGet()).toEqual({ 'text/plain': 'moved' });
    expect(contents.keyEvents()).toEqual([]);
  });

  // Story: S3 text the page writes through the shimmed navigator.clipboard stays in the surface and is readable
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040): surface shim owns navigator.clipboard
  // Catches: clipboard_get returning a stale main-process copy after the editor wrote via navigator.clipboard
  it('clipboard_get reflects what the page wrote to its private clipboard, without the system clipboard', async() => {
    const { session, contents } = await ready();
    contents.page.clipboard = { 'text/plain': 'written by the editor' };
    expect(await session.clipboardGet()).toEqual({ 'text/plain': 'written by the editor' });
    for (const spy of Object.values(systemClipboard)) expect(spy).not.toHaveBeenCalled();
  });

  // Story: S3 agents can seed and read the private clipboard; bad data is refused
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: arrays/non-string values accepted, empty MIME types accepted
  it('clipboard_set replaces contents, syncs them into the page, and refuses malformed data', async() => {
    const { session, contents } = await ready();
    expect(await session.clipboardSet({ 'text/plain': 'a' })).toEqual({ types: ['text/plain'] });
    expect(await session.clipboardSet({ 'text/html': '<p>b</p>' })).toEqual({ types: ['text/html'] });
    expect(contents.page.clipboard).toEqual({ 'text/html': '<p>b</p>' });
    await expect(session.clipboardSet(['x'] as any)).rejects.toThrow(/MIME types/);
    await expect(session.clipboardSet({ ' ': 'x' })).rejects.toThrow(/non-empty MIME/);
    await expect(session.clipboardSet({ 'text/plain': 5 as any })).rejects.toThrow(/string values/);
    expect(systemClipboard.writeText).not.toHaveBeenCalled();
  });

  // Story: S3/S5 two surfaces never share a clipboard
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a module-level clipboard leaking one agent's copied text into another agent's surface
  it('keeps each surface clipboard private', async() => {
    const first = await ready();
    const second = await ready();
    await first.session.clipboardSet({ 'text/plain': 'secret from A' });
    expect(await second.session.clipboardGet()).toEqual({});
  });
});

describe('FilesSurfaceSession dialogs', () => {
  // Story: S1 page dialogs never block or appear to the human; the agent chooses confirm's answer
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040): surface shim blocks dialogs
  // Catches: a non-boolean confirm default accepted, or the setting not reaching the page
  it('set_confirm_default updates the page shim and refuses non-booleans', async() => {
    const { session, contents } = await ready();
    expect(await session.setConfirmDefault(true)).toEqual({ confirm_default: true });
    expect(contents.page.confirmDefault).toBe(true);
    await expect(session.setConfirmDefault('yes' as any)).rejects.toThrow(/confirm_default must be a boolean/);
    expect(contents.page.confirmDefault).toBe(true);
  });
});

describe('FilesSurfaceSession viewport and screenshots', () => {
  // Story: S4 screenshots at 1440 and 390 width
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a 390 mobile screenshot captured at the old desktop width, the surface moved on-screen, or bytes not saved
  it.each([[1440, 900], [390, 844]])('captures a %i-wide screenshot into the screenshot store at that viewport, still parked off-screen', async(width, height) => {
    const { session, contents, tabManager, owner, screenshotStore } = await ready();
    await session.setViewport({ width, height });
    const shot = await session.screenshot();

    expect(screenshotStore.savePng).toHaveBeenCalledTimes(1);
    expect(screenshotStore.savePng.mock.calls[0][0].toString()).toBe('png-bytes');
    expect(shot).toEqual({ path: '/home/u/sulla/artifacts/screenshots/ss_1.png', bytes: 9 });
    expect(session.currentViewport).toEqual({ width, height });
    expect(tabManager.setAgentFilesSurfaceBounds).toHaveBeenLastCalledWith(owner, 'surface-1', { x: -(width + 100), y: 0, width, height });
    expect(contents.emulated.at(-1)).toMatchObject({ viewSize: { width, height }, screenSize: { width, height } });
  });

  // Story: S4 viewport is validated 320-3840 x 320-2160
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a 0/huge/fractional viewport accepted and breaking the renderer, or a refused resize changing the size
  it.each([
    { width: 319, height: 900 }, { width: 3841, height: 900 }, { width: 1440, height: 319 },
    { width: 1440, height: 2161 }, { width: 390.5, height: 844 },
  ])('refuses viewport %j and keeps the current size', async(viewport) => {
    const { session } = await ready();
    await expect(session.setViewport(viewport)).rejects.toThrow(/viewport requires integer width/);
    expect(session.currentViewport).toEqual({ width: 1440, height: 900 });
  });

  it('accepts the exact bounds 320x320 and 3840x2160', async() => {
    const { session } = await ready();
    expect(await session.setViewport({ width: 320, height: 320 })).toEqual({ width: 320, height: 320 });
    expect(await session.setViewport({ width: 3840, height: 2160 })).toEqual({ width: 3840, height: 2160 });
  });
});

describe('FilesSurfaceSession dispose', () => {
  // Story: S5 a closed surface cannot be driven and leaves no debugger or emulation behind
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: input sent to a closed/destroyed renderer, debugger left attached, clipboard data surviving close
  it('dispose detaches the debugger it attached, clears clipboard and emulation, and refuses further input', async() => {
    const { session, contents } = await ready();
    await session.clipboardSet({ 'text/plain': 'x' });
    session.dispose();

    expect(contents.debugger.detach).toHaveBeenCalledTimes(1);
    expect(contents.emulated.at(-1)).toBe('cleared');
    await expect(session.type('hi')).rejects.toThrow('Files surface is closed');
    await expect(session.clipboardGet()).rejects.toThrow('Files surface is closed');
    session.dispose();
    expect(contents.debugger.detach).toHaveBeenCalledTimes(1);
  });

  // Story: S5 a renderer destroyed or crashed underneath the agent releases its record
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a crashed/destroyed renderer staying listed as a live surface
  it('calls onTerminated when the renderer is destroyed and refuses further input', async() => {
    const { session, contents, terminated, shim } = await ready();
    contents.destroyed = true;
    contents.emit('destroyed');
    expect(terminated).toHaveBeenCalledTimes(1);
    expect(shim.removeCdpGuards).toHaveBeenCalledWith(contents);
    expect(contents.debugger.detach).not.toHaveBeenCalled();
    await expect(session.press('a')).rejects.toThrow('Files surface is closed');
  });

  it('calls onTerminated when the renderer process is gone', async() => {
    const { contents, terminated } = await ready();
    contents.emit('render-process-gone');
    expect(terminated).toHaveBeenCalledTimes(1);
  });

  // Story: S5 a surface must not detach a debugger someone else attached
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: dispose detaching DevTools/another tool's pre-existing debugger session
  it('does not detach a debugger that was already attached before the surface started', async() => {
    const { session, contents } = build();
    contents.attached = true;
    await session.initialize();
    expect(contents.debugger.attach).not.toHaveBeenCalled();
    session.dispose();
    expect(contents.debugger.detach).not.toHaveBeenCalled();
  });
});

describe('FilesSurfaceSession round-2 isolation', () => {
  // Story: S1 dialogs and native pickers are blocked from the very first page script, including in iframes
  // Asked: 2027-01-01 · Source: Files QA-PATH.md Q1 no-pre-navigation-CDP requirement
  // Catches: renderer-bound CDP deadlocking before the preload-protected target has navigated
  it('navigates before any renderer-bound command or debugger attachment', async() => {
    const { session, contents, tabManager, shim } = build();
    tabManager.startAgentFilesSurface.mockImplementation(() => {
      expect(contents.getOSProcessId()).toBe(0);
      expect(contents.commands).toEqual([]);
      expect(contents.debugger.attach).not.toHaveBeenCalled();
      expect(shim.installCdpGuards).not.toHaveBeenCalled();
      contents.url = 'app://./agent.html?tabHost=1&tabId=surface-1&windowKey=main';
      contents.emit('did-finish-load');
    });
    await session.initialize();
    expect(shim.install).toHaveBeenCalled();
  });

  // Story: S2 keyboard input never opens a native select/date/color/file picker on the human's screen
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): keyboard-opened native selects
  // Catches: press(' ')/press('ArrowDown')/type() on a focused <select> popping a native menu over the human's window
  for (const [name, run] of [
    ['type', (session: FilesSurfaceSession) => session.type('a')],
    ['press', (session: FilesSurfaceSession) => session.press('ArrowDown')],
  ] as const) {
    it(`${ name } is refused with no key sent while a native picker control has focus`, async() => {
      const { session, contents } = await ready();
      contents.answers.unshift({ match: "['color','date','datetime-local','month','time','week','file']", value: true });
      await expect(run(session)).rejects.toThrow(/native picker controls/);
      expect(contents.keyEvents()).toEqual([]);
    });
  }

  it('keyboard input still works when an ordinary element has focus', async() => {
    const { session, contents } = await ready();
    await session.press('Tab');
    expect(contents.keyEvents().length).toBeGreaterThan(0);
  });

  // Story: S1 a hidden surface can always be closed; a page beforeunload never raises a native "Leave site?" dialog
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  // Catches: will-prevent-unload left at default, so closing the surface shows a native dialog or blocks close
  it('overrides beforeunload prevention so close never prompts the human', async() => {
    const { contents } = await ready();
    const event = { preventDefault: vi.fn() };
    contents.emit('will-prevent-unload', event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });

  // Story: S5 a closed surface leaves no CDP auto-attach listener behind
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  // Catches: dispose leaving the pre-navigation target listener on a recycled renderer
  it('dispose removes the pre-navigation shim', async() => {
    const { session, contents, shim } = await ready();
    session.dispose();
    expect(shim.removeCdpGuards).toHaveBeenCalledWith(contents);
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('Files reliability regressions', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: punctuation accidentally inserting or deleting cells instead of typing
  it.each([['-',189],['.',190],['/',191],['!',49],[')',48],[';',186],[' ',32],['=',187],['[',219],[']',221],['\\',220],["'",222],[',',188],['`',192],['?',191],[':',186],['_',189],['+',187],['{',219],['}',221],['|',220],['~',192],['@',50],['#',51],['$',52],['%',53],['^',54],['&',55],['*',56],['(',57]])('types %s using VK %i', async(key, vk) => {
    const { session, contents } = await ready();
    await session.press(key as string);
    expect(contents.keyEvents()[0]).toMatchObject({ windowsVirtualKeyCode: vk, text: key });
    if (key === '/') await expect(session.press('/', { meta: true })).resolves.toMatchObject({ pressed: '/' });
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: queued operations overtaking an unfinished input operation
  it('serializes concurrent input and continues after a refused operation', async() => {
    const { session, contents } = await ready();
    const first = session.type('first');
    const rejected = expect(session.press('F13')).rejects.toThrow(/key/i);
    const last = session.type('last');
    await Promise.all([first, rejected, last]);
    expect(contents.commands.filter(c => c.method === 'Input.insertText').map(c => c.params.text)).toEqual(['first','last']);
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: about:blank or a prefix-colliding surface preparing the wrong target
  it('ignores unrelated completed loads until the exact target finishes', async() => {
    const { session, contents, tabManager, shim } = build();
    tabManager.startAgentFilesSurface.mockImplementation(() => {});
    const opening = session.initialize();
    for (const url of ['about:blank','app://./agent.html?tabHost=1&tabId=surface-10']) {
      contents.url = url;
      contents.emit('did-finish-load');
      await Promise.resolve();
      expect(shim.install).not.toHaveBeenCalled();
    }
    contents.url = 'app://./agent.html?tabHost=1&tabId=surface-1';
    contents.emit('did-finish-load');
    await opening;
    expect(shim.install).toHaveBeenCalled();
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: navigation failure hanging until the load deadline
  it('ignores aborts and subframe errors but rejects a main-frame failure immediately', async() => {
    const { session, contents, tabManager } = build();
    tabManager.startAgentFilesSurface.mockImplementation(() => {});
    const opening = session.initialize();
    contents.emit('did-fail-load', {}, -3, 'aborted', '', true);
    contents.emit('did-fail-load', {}, -2, 'subframe', '', false);
    contents.emit('did-fail-load', {}, -2, 'failed', '', true);
    await expect(opening).rejects.toThrow(/navigation failed/);
    expect(contents.listeners.get('did-fail-load')).toEqual([]);
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: Retina screenshot scaling or stale resized state
  it('uses display DPR and marks only new capture sizes as resized', async() => {
    const { session, screenshots } = await ready();
    await session.screenshot();
    await session.screenshot();
    await session.screenshot({ width: 390, height: 844 });
    expect(screenshots.placements.map(p => [p.displayDpr,p.resized])).toEqual([[2,true],[2,false],[2,true]]);
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: a capture resize interleaving with another caller operation
  it('captures its requested viewport before a concurrent resize', async() => {
    const { session, screenshots } = await ready();
    await Promise.all([session.screenshot({ width: 390, height: 844 }), session.setViewport({ width: 800, height: 600 })]);
    expect(screenshots.placements[0].parkedViewport).toEqual({ width: 390, height: 844 });
    expect(session.currentViewport).toEqual({ width: 800, height: 600 });
  });
});

describe('real renderer readiness', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: code editors or initially zero-sized Univer canvases falsely timing out
  it.each(['code','canvas','database'])('initializes a real %s readiness DOM and clears polling', async(kind) => {
    vi.useFakeTimers();
    document.body.innerHTML = kind === 'code' ? '<div class="document-editor-shell"><div class="code-editor-pane"></div></div>' : '<div class="spreadsheet-editor-shell"><div class="spreadsheet-grid"><canvas width="300" height="200"></canvas></div></div>';
    const { session, contents } = build();
    const execute = contents.executeJavaScript.bind(contents);
    let visible = false;
    const canvas = document.querySelector('canvas');
    if (canvas) canvas.getBoundingClientRect = () => ({ width: visible ? 300 : 0, height: visible ? 200 : 0 }) as DOMRect;
    let inspected = false;
    vi.spyOn(contents, 'executeJavaScript').mockImplementation(async(source: string) => {
      if (source.includes('MutationObserver')) {
        inspected = true;
        return new Function(`return ${ source }`)();
      }
      return execute(source);
    });
    let done = false;
    const opening = session.initialize().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(inspected).toBe(true);
    if (kind !== 'code') {
      expect(done).toBe(false);
      if (kind === 'database') {
        const overlay = document.createElement('div'); overlay.className = 'spreadsheet-database-overlay'; document.body.append(overlay);
      } else visible = true; // Layout-only changes do not trigger MutationObserver: polling must handle them.
      await vi.advanceTimersByTimeAsync(100);
    }
    await opening;
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    session.dispose();
    document.body.innerHTML = '';
  });
});

describe('capture recovery', () => {
  // Story: Jonathon can capture reliable Files screenshots after reloads and on any display
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Retina screenshots
  // Catches: a missing or invalid screen scale breaking screenshot placement
  it.each([0,NaN,-1])('falls back to DPR 1 for invalid scale %s', async(scaleFactor) => {
    display.getDisplayMatching.mockReturnValue({ scaleFactor });
    const { session, screenshots } = await ready();
    await session.screenshot();
    expect(screenshots.placements[0].displayDpr).toBe(1);
  });
  // Story: Jonathon can capture reliable Files screenshots after reloads and on any display
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Retina screenshots
  // Catches: reloads retaining old screenshot-size state
  it('marks the first capture after a reload resized again', async() => {
    const { session, contents, screenshots, shim } = await ready();
    await session.screenshot();
    contents.emit('did-finish-load');
    await vi.waitFor(() => expect(shim.install).toHaveBeenCalledTimes(2));
    await session.screenshot();
    expect(screenshots.placements.map(p => p.resized)).toEqual([true,true]);
  });
});

// Story: Jonathon can apply numbered and bulleted list shortcuts in the real Files editor
// Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, keyboard reliability; Opus MF-R1
// Catches: shifted shortcut digits remapped to symbols and rejected before reaching the editor
it.each([
  ['7', { meta: true, shift: true }, 12, 55],
  ['8', { meta: true, shift: true }, 12, 56],
  ['7', { ctrl: true, shift: true }, 10, 55],
  ['8', { ctrl: true, shift: true }, 10, 56],
])('dispatches modified Shift+%s without symbol remapping', async(key, modifiers, mask, virtualKey) => {
  const { session, contents } = await ready();
  await session.press(key, modifiers);
  expect(contents.keyEvents()).toEqual([
    expect.objectContaining({ type: 'rawKeyDown', key, code: `Digit${key}`, windowsVirtualKeyCode: virtualKey, modifiers: mask }),
    expect.objectContaining({ type: 'keyUp', key, code: `Digit${key}`, windowsVirtualKeyCode: virtualKey, modifiers: mask }),
  ]);
});
