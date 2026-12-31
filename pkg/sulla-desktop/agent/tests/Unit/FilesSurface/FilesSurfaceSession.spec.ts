// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for one hidden real-Files editor surface (QA path epic, PR #5030): agents drive the
// real document/spreadsheet editor with real CDP input, a private clipboard, and screenshots.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The system clipboard must never be touched by a surface; spy on every Electron clipboard entry point.
const systemClipboard = vi.hoisted(() => ({
  readText: vi.fn(), writeText: vi.fn(), readHTML: vi.fn(), writeHTML: vi.fn(), write: vi.fn(), read: vi.fn(), clear: vi.fn(),
}));
vi.mock('electron', () => ({ clipboard: systemClipboard, default: { clipboard: systemClipboard } }));

import { AgentViewportPolicy } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { FilesSurfaceSession } from '@pkg/main/filesSurface/FilesSurfaceSession';

type Command = { method: string; params: any };

/** Stand-in for the hidden renderer: records CDP traffic and answers page scripts. */
class FakeSurfaceContents {
  readonly commands: Command[] = [];
  readonly scripts: string[] = [];
  readonly listeners = new Map<string, Array<(...args: any[]) => void>>();
  destroyed = false;
  attached = false;
  emulated: any[] = [];
  /** Page-script answers, matched by a substring of the script. */
  answers: Array<{ match: string; value: unknown }> = [{ match: 'MutationObserver', value: { state: 'ready' } }];

  readonly debugger = {
    isAttached: () => this.attached,
    attach: vi.fn(() => { this.attached = true; }),
    detach: vi.fn(() => { this.attached = false; }),
    sendCommand: vi.fn(async(method: string, params: any = {}) => { this.commands.push({ method, params }); return {}; }),
  };

  isDestroyed() { return this.destroyed; }
  isCrashed() { return false; }
  isLoading() { return false; }
  isLoadingMainFrame() { return false; }
  getURL() { return 'app://index.html#/Browser/surface'; }
  getOSProcessId() { return 42; }
  enableDeviceEmulation(params: any) { this.emulated.push(params); }
  disableDeviceEmulation() { this.emulated.push('cleared'); }
  on(event: string, listener: (...args: any[]) => void) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); return this; }
  once(event: string, listener: (...args: any[]) => void) { return this.on(event, listener); }
  removeListener() { return this; }
  emit(event: string) { for (const listener of this.listeners.get(event) ?? []) listener(); }
  async executeJavaScript(script: string) {
    this.scripts.push(script);
    return this.answers.find(answer => script.includes(answer.match))?.value;
  }
  keyEvents() { return this.commands.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => c.params); }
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
  const owner = { isDestroyed: vi.fn(() => false), focus: vi.fn(), show: vi.fn() };
  const tabManager = { setBounds: vi.fn() };
  const screenshots = new FakeScreenshots();
  const disposed = vi.fn();
  const session = new FilesSurfaceSession(
    'surface-1', 'job-a', 'file-1', 'Projects/qa/plan.md', 'collection-1',
    owner as any, contents as any, tabManager as any, new AgentViewportPolicy(), new ParkedViewportEmulation(),
    screenshots as any, viewport, disposed,
  );
  return { session, contents, owner, tabManager, screenshots, disposed };
}

async function ready(viewport?: { width: number; height: number }) {
  const harness = build(viewport);
  await harness.session.initialize();
  harness.contents.commands.length = 0;
  return harness;
}

beforeEach(() => { for (const spy of Object.values(systemClipboard)) spy.mockReset(); });

describe('FilesSurfaceSession startup', () => {
  // Story: S1 an agent can open a real Files document in a hidden surface without focusing any window
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the surface parked on-screen, focus emulation missing (keys ignored while unfocused), or the window focused
  it('waits for the real editor, enables focus emulation, and parks the surface off-screen without focusing the window', async() => {
    const { session, contents, owner, tabManager } = build();
    await session.initialize();

    expect(contents.debugger.attach).toHaveBeenCalledWith('1.3');
    expect(contents.commands).toContainEqual({ method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true } });
    expect(tabManager.setBounds).toHaveBeenLastCalledWith(owner, 'surface-1', { x: -1540, y: 0, width: 1440, height: 900 });
    expect(owner.focus).not.toHaveBeenCalled();
    expect(owner.show).not.toHaveBeenCalled();
  });

  // Story: S1 the agent learns when the real editor could not load the file
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an editor error screen reported as a ready surface the agent then types into
  it('rejects with the editor error text when the real Files editor shows an error state', async() => {
    const { session, contents } = build();
    contents.answers = [{ match: 'MutationObserver', value: { state: 'error', message: 'File is locked' } }];
    await expect(session.initialize()).rejects.toThrow('The real Files editor failed to load: File is locked');
    expect(contents.debugger.attach).not.toHaveBeenCalled();
  });

  // Story: S1 a surface whose renderer never becomes ready fails instead of hanging the agent
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a timed-out editor treated as ready
  it('rejects when the editor never reports ready', async() => {
    const { session, contents } = build();
    contents.answers = [{ match: 'MutationObserver', value: { state: 'timeout' } }];
    await expect(session.initialize()).rejects.toThrow(/Timed out waiting for the real Files/);
    expect(contents.debugger.attach).not.toHaveBeenCalled();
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

  // Story: S2 Cmd/Ctrl/Alt combos reach the editor as shortcuts, not typed letters
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: wrong modifier bits (alt=1 ctrl=2 meta=4 shift=8), or a char event typing "b" into the document on Cmd+B
  it.each([
    [{ alt: true }, 1],
    [{ ctrl: true }, 2],
    [{ meta: true }, 4],
    [{ shift: true }, 8],
    [{ meta: true, shift: true }, 12],
    [{ alt: true, ctrl: true, meta: true, shift: true }, 15],
  ])('press with modifiers %j uses CDP mask %i', async(modifiers, mask) => {
    const { session, contents } = await ready();
    const result = await session.press('b', modifiers);

    expect(result).toEqual({ pressed: 'b', modifiers });
    const events = contents.keyEvents();
    expect(events.every(event => event.modifiers === mask)).toBe(true);
    const typesCharacter = !modifiers.alt && !modifiers.ctrl && !modifiers.meta;
    expect(events.map(event => event.type)).toEqual(typesCharacter ? ['keyDown', 'char', 'keyUp'] : ['keyDown', 'keyUp']);
    expect(events[0]).toMatchObject({ code: 'KeyB', key: modifiers.shift ? 'B' : 'b' });
  });

  // Story: S2 Enter and special keys work; a plain letter types one character
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: Enter emitting a char event (double newline), Space missing its text, digits missing their code
  it('Enter sends no char event, Space and digits type their text, Esc aliases Escape', async() => {
    const { session, contents } = await ready();
    await session.press('Enter');
    await session.press('space');
    await session.press('7');
    await session.press('Esc');

    expect(contents.keyEvents().map(e => `${ e.type }:${ e.key }:${ e.code }:${ e.windowsVirtualKeyCode }${ e.text !== undefined ? `:${ e.text }` : '' }`)).toEqual([
      'keyDown:Enter:Enter:13', 'keyUp:Enter:Enter:13',
      'keyDown: :Space:32', 'char: :Space:32: ', 'keyUp: :Space:32',
      'keyDown:7:Digit7:55', 'char:7:Digit7:55:7', 'keyUp:7:Digit7:55',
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

    expect(await session.click('.toolbar [aria-label="Bold"]')).toEqual({ x: 120, y: 40, selector: '.toolbar [aria-label="Bold"]' });
    expect(contents.scripts.at(-1)).toContain(JSON.stringify('.toolbar [aria-label="Bold"]'));
    expect(contents.commands.map(c => [c.params.type, c.params.button ?? null])).toEqual([
      ['mouseMoved', null], ['mousePressed', 'left'], ['mouseReleased', 'left'],
    ]);

    contents.commands.length = 0;
    await session.hover(undefined, 10, 20);
    expect(contents.commands).toEqual([{ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 10, y: 20 } }]);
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
    expect(session.clipboardGet()).toEqual({ 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' });
    expect(await session.press('V', { ctrl: true })).toMatchObject({ pasted: true, types: ['text/plain', 'text/html'] });

    const pasteScript = contents.scripts.find(script => script.includes("ClipboardEvent('paste'"))!;
    expect(pasteScript).toContain(JSON.stringify({ 'text/plain': 'Hello', 'text/html': '<b>Hello</b>' }));
    expect(contents.keyEvents()).toEqual([]);
    for (const spy of Object.values(systemClipboard)) expect(spy).not.toHaveBeenCalled();
  });

  // Story: S3 cut replaces the private clipboard (not merging old data)
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: stale MIME types from an earlier copy pasted along with the cut text
  it('Cmd+X replaces the previous private clipboard contents and dispatches a cut event', async() => {
    const { session, contents } = await ready();
    session.clipboardSet({ 'text/plain': 'old', 'text/html': '<i>old</i>' });
    contents.answers.push({ match: 'new ClipboardEvent("cut"', value: { data: { 'text/plain': 'moved', ignored: 5 }, defaultPrevented: true, target: 'div' } });

    expect(await session.press('x', { meta: true })).toMatchObject({ cut: true });
    expect(session.clipboardGet()).toEqual({ 'text/plain': 'moved' });
    expect(contents.keyEvents()).toEqual([]);
  });

  // Story: S3 Alt-modified C/X/V are ordinary key presses, not clipboard shortcuts
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: Cmd+Alt+V (paste-as-plain etc.) hijacked as a private paste
  it('Cmd+Alt+V is sent as a real key with mask 5, not routed to the private clipboard', async() => {
    const { session, contents } = await ready();
    await session.press('v', { meta: true, alt: true });
    expect(contents.keyEvents().map(e => [e.type, e.modifiers])).toEqual([['keyDown', 5], ['keyUp', 5]]);
    expect(contents.scripts.some(script => script.includes('ClipboardEvent'))).toBe(false);
  });

  // Story: S3 agents can seed and read the private clipboard; bad data is refused
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: arrays/non-string values accepted, empty MIME types accepted, or a failed set leaving stale data
  it('clipboard_set replaces contents and refuses malformed data', () => {
    const harness = build();
    const { session } = harness;
    expect(session.clipboardSet({ 'text/plain': 'a' })).toEqual({ types: ['text/plain'] });
    expect(session.clipboardSet({ 'text/html': '<p>b</p>' })).toEqual({ types: ['text/html'] });
    expect(session.clipboardGet()).toEqual({ 'text/html': '<p>b</p>' });
    expect(() => session.clipboardSet(['x'] as any)).toThrow(/MIME types/);
    expect(() => session.clipboardSet({ ' ': 'x' })).toThrow(/non-empty MIME/);
    expect(() => session.clipboardSet({ 'text/plain': 5 as any })).toThrow(/string values/);
    expect(systemClipboard.writeText).not.toHaveBeenCalled();
  });

  // Story: S3/S5 two surfaces never share a clipboard
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a module-level clipboard leaking one agent's copied text into another agent's surface
  it('keeps each surface clipboard private', () => {
    const first = build().session;
    const second = build().session;
    first.clipboardSet({ 'text/plain': 'secret from A' });
    expect(second.clipboardGet()).toEqual({});
  });
});

describe('FilesSurfaceSession viewport and screenshots', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'files-surface-spec-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  // Story: S4 screenshots at 1440 and 390 width
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a 390 mobile screenshot captured at the old desktop width, or the surface moved on-screen to resize
  it.each([[1440, 900], [390, 844]])('captures a %i-wide screenshot to the requested path at that viewport, still parked off-screen', async(width, height) => {
    const { session, contents, tabManager, owner } = await ready();
    session.setViewport({ width, height });
    const target = path.join(dir, `shot-${ width }.png`);
    const shot = await session.screenshot(target);

    expect(shot).toEqual({ path: target, width, height, bytes: 9 });
    expect(readFileSync(target, 'utf8')).toBe('png-bytes');
    expect(session.currentViewport).toEqual({ width, height });
    expect(tabManager.setBounds).toHaveBeenLastCalledWith(owner, 'surface-1', { x: -(width + 100), y: 0, width, height });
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
    expect(() => session.setViewport(viewport)).toThrow(/viewport requires integer width/);
    expect(session.currentViewport).toEqual({ width: 1440, height: 900 });
  });

  it('accepts the exact bounds 320x320 and 3840x2160', async() => {
    const { session } = await ready();
    expect(session.setViewport({ width: 320, height: 320 })).toEqual({ width: 320, height: 320 });
    expect(session.setViewport({ width: 3840, height: 2160 })).toEqual({ width: 3840, height: 2160 });
  });
});

describe('FilesSurfaceSession dispose', () => {
  // Story: S5 a closed surface cannot be driven and leaves no debugger or emulation behind
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: input sent to a closed/destroyed renderer, debugger left attached, clipboard data surviving close
  it('dispose detaches the debugger it attached, clears clipboard and emulation, and refuses further input', async() => {
    const { session, contents } = await ready();
    session.clipboardSet({ 'text/plain': 'x' });
    session.dispose();

    expect(contents.debugger.detach).toHaveBeenCalledTimes(1);
    expect(contents.emulated.at(-1)).toBe('cleared');
    await expect(session.type('hi')).rejects.toThrow('Files surface is closed');
    expect(() => session.clipboardGet()).toThrow('Files surface is closed');
    session.dispose();
    expect(contents.debugger.detach).toHaveBeenCalledTimes(1);
  });

  // Story: S5 a renderer destroyed underneath the agent releases its record
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a crashed/destroyed renderer staying listed as a live surface
  it('calls onDisposed when the renderer is destroyed and refuses further input', async() => {
    const { session, contents, disposed } = await ready();
    contents.destroyed = true;
    contents.emit('destroyed');
    expect(disposed).toHaveBeenCalledTimes(1);
    await expect(session.press('a')).rejects.toThrow('Files surface is closed');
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
