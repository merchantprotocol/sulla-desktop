// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the exact script FilesSurfaceRendererShim injects into the hidden Files surface page (QA path, #5040/#5043).
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { FilesSurfaceRendererShim } from '@pkg/main/filesSurface/FilesSurfaceRendererShim';

type SurfaceState = { confirmDefault: boolean; dialogs: Array<{ type: string; message: string; result?: unknown }>; clipboard: Record<string, string> };
const surfaceState = () => (window as any).__sullaFilesSurfaceState as SurfaceState;

/** Captures the injected script the way Electron's executeJavaScript receives it, then runs it in this jsdom page. */
async function injectedScript(): Promise<string> {
  let script = '';
  await new FilesSurfaceRendererShim().install({ isDestroyed: () => false, executeJavaScript: async(source: string) => { script = source; } } as any);
  return script;
}

let script: string;
beforeAll(async() => {
  script = await injectedScript();
  for (const proto of [HTMLInputElement.prototype, HTMLSelectElement.prototype] as any[]) {
    proto.showPicker = vi.fn();
  }
  new Function(script)();
});

describe('Files surface renderer shim', () => {
  // Story: S1 an agent can open a real Files document in a hidden surface at all
  // Asked: 2026-12-31 · Source: QA path unit-test finding (fixed in #5043)
  // Catches: method-syntax source ("installInPage() {") injected as a SyntaxError, failing every files_surface_open
  it('injects a script that parses as JavaScript', () => {
    expect(() => new Function(script)).not.toThrow();
  });

  // Story: S1 page dialogs never pop up for the human or block the hidden renderer
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: alert/confirm/prompt/print opening real modal dialogs, or confirm ignoring the agent-chosen default
  it('records alert, confirm, prompt and print instead of opening dialogs, and confirm returns the agent default', () => {
    expect(window.alert('Saved')).toBeUndefined();
    expect(window.confirm('Delete row?')).toBe(false);
    surfaceState().confirmDefault = true;
    expect(window.confirm('Discard?')).toBe(true);
    expect(window.prompt('Name?')).toBeNull();
    window.print();
    expect(surfaceState().dialogs.map(({ type, message, result }) => [type, message, result])).toEqual([
      ['alert', 'Saved', undefined], ['confirm', 'Delete row?', false], ['confirm', 'Discard?', true], ['prompt', 'Name?', null], ['print', '', undefined],
    ]);
  });

  // Story: S3 cut/copy/paste never touch the system clipboard, even through the async Clipboard API
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: navigator.clipboard reading or writing the human's real system clipboard from the hidden surface
  it('routes navigator.clipboard text reads and writes to the private surface clipboard', async() => {
    surfaceState().clipboard = { 'text/html': '<b>old</b>' };
    await navigator.clipboard.writeText('from the editor');
    expect(surfaceState().clipboard).toEqual({ 'text/html': '<b>old</b>', 'text/plain': 'from the editor' });
    surfaceState().clipboard = { 'text/plain': 'seeded by the agent' };
    expect(await navigator.clipboard.readText()).toBe('seeded by the agent');
  });

  // Story: S1 native pickers (select/color/date/file) never open OS popups over the human's screen
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: a click on a native control opening an OS picker window, or ordinary editor clicks being swallowed
  it('blocks pointer activation of native picker controls but not of ordinary elements', () => {
    document.body.innerHTML = '<select id="s"><option>a</option></select><input id="f" type="file"><div id="d">text</div>';
    const press = (id: string) => {
      const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      document.getElementById(id)!.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press('s')).toBe(true);
    expect(press('f')).toBe(true);
    expect(press('d')).toBe(false);
  });

  // Story: S3 reinstalling the shim after a reload keeps the surface's private state
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: a second install replacing the state object and dropping the clipboard/dialog log
  it('reuses the existing state when injected again', () => {
    const before = surfaceState();
    before.clipboard = { 'text/plain': 'kept' };
    new Function(script)();
    expect(surfaceState()).toBe(before);
    expect(surfaceState().clipboard).toEqual({ 'text/plain': 'kept' });
  });
});

describe('Files surface renderer shim: iframes and keyboard pickers (round 2)', () => {
  // Story: S1 dialogs inside embedded frames never reach the human either
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): iframe dialogs
  // Catches: a sandboxed iframe granted allow-modals showing a real alert/confirm from the hidden surface
  it('strips allow-modals from iframe sandboxes set through setAttribute, keeping the other tokens', () => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-modals ALLOW-MODALS allow-forms');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    const div = document.createElement('div');
    div.setAttribute('data-sandbox', 'allow-modals');
    expect(div.getAttribute('data-sandbox')).toBe('allow-modals');
  });

  it('strips allow-modals from iframes added to the page later, including nested ones', async() => {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = '<iframe sandbox="allow-modals allow-scripts"></iframe>';
    document.body.appendChild(wrapper);
    await vi.waitFor(() => expect(wrapper.querySelector('iframe')!.getAttribute('sandbox')).toBe('allow-scripts'));
  });

  // Story: S2 keyboard input never opens a native select popup on the human's screen
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): keyboard-opened native selects
  // Catches: Space/Alt+ArrowDown on a focused <select> opening the OS menu
  it('cancels keydown on native picker controls but not on ordinary inputs', () => {
    const select = document.createElement('select');
    const text = document.createElement('input');
    document.body.append(select, text);
    const onSelect = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    const onText = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    select.dispatchEvent(onSelect);
    text.dispatchEvent(onText);
    expect(onSelect.defaultPrevented).toBe(true);
    expect(onText.defaultPrevented).toBe(false);
  });
});

describe('Files surface renderer shim: script-driven pickers (round 3)', () => {
  // Story: S1 script-driven pickers (detached input.click(), showPicker()) never open OS popups over the human's screen
  // Asked: 2026-12-31 · Source: Opus epic re-review round 2 must-fix (#5061)
  // Catches: a detached <input type=file> clicked from script, which never passes through the document listeners
  it('turns click() on detached picker inputs into a recorded no-op while ordinary inputs still click', () => {
    surfaceState().dialogs.length = 0;
    const file = document.createElement('input');
    file.type = 'file';
    const color = document.createElement('input');
    color.type = 'COLOR';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    const clicks: string[] = [];
    for (const input of [file, color, checkbox]) input.addEventListener('click', () => clicks.push(input.type));
    file.click();
    color.click();
    checkbox.click();
    expect(clicks).toEqual(['checkbox']);
    expect(checkbox.checked).toBe(true);
    expect(surfaceState().dialogs.map(({ type, message, result }) => [type, message, result])).toEqual([['picker', 'file', false], ['picker', 'color', false]]);
  });

  it('turns showPicker() on inputs and selects into a recorded no-op', () => {
    // jsdom has no showPicker; give it a native one that would "open" a picker, as Chromium does, then re-inject.
    const opened: string[] = [];
    for (const proto of [HTMLInputElement.prototype, HTMLSelectElement.prototype] as any[]) {
      if (!('showPicker' in proto)) proto.showPicker = function(this: HTMLElement) { opened.push(this.tagName); };
    }
    new Function(script)();
    surfaceState().dialogs.length = 0;
    const date = document.createElement('input');
    date.type = 'date';
    const select = document.createElement('select');
    (date as any).showPicker();
    (select as any).showPicker();
    expect(opened).toEqual([]);
    expect(surfaceState().dialogs.map(({ type, message, result }) => [type, message, result])).toEqual([['picker', 'date', false], ['picker', 'select', false]]);
  });
});

describe('Files surface renderer shim: main-process dialog backstop (round 3)', () => {
  class FakeDebugger {
    attached = true;
    readonly listeners: Array<(...args: any[]) => void> = [];
    readonly sendCommand = vi.fn(async(..._args: any[]) => ({}));
    isAttached() { return this.attached; }
    on(_event: string, listener: (...args: any[]) => void) { this.listeners.push(listener); }
    removeListener(_event: string, listener: (...args: any[]) => void) { this.listeners.splice(this.listeners.indexOf(listener), 1); }
  }
  const setup = async() => {
    const debuggerApi = new FakeDebugger();
    const scripts: string[] = [];
    const wc = { isDestroyed: () => false, debugger: debuggerApi, executeJavaScript: vi.fn(async(source: string) => { scripts.push(source); }) } as any;
    await new FilesSurfaceRendererShim().installCdpGuards(wc);
    return { debuggerApi, wc, scripts, emit: (...args: any[]) => debuggerApi.listeners[0]({}, ...args) };
  };

  // Story: S1 a native file chooser never opens from the hidden surface, in the page or in any frame
  // Asked: 2026-12-31 · Source: Opus epic re-review round 2 must-fix (#5061)
  // Catches: Page.setInterceptFileChooserDialog not enabled, so Chromium shows the OS file picker
  it('intercepts file choosers on the page and on attached frames', async() => {
    const { debuggerApi, emit } = await setup();
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Page.setInterceptFileChooserDialog', { enabled: true }, undefined);
    emit('Target.attachedToTarget', { sessionId: 'frame-9', targetInfo: { type: 'iframe' } });
    await vi.waitFor(() => expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Page.setInterceptFileChooserDialog', { enabled: true }, 'frame-9'));
  });

  it('records an intercepted file chooser as refused and never accepts it', async() => {
    const { debuggerApi, scripts, emit } = await setup();
    debuggerApi.sendCommand.mockClear();
    emit('Page.fileChooserOpened', { mode: 'selectMultiple', frameId: 'f' });
    await vi.waitFor(() => expect(scripts).toHaveLength(1));
    expect(scripts[0]).toContain('"type":"file-chooser"');
    expect(scripts[0]).toContain('"message":"selectMultiple"');
    expect(scripts[0]).toContain('"result":false');
    expect(debuggerApi.sendCommand.mock.calls.map(([method]) => method)).not.toContain('Page.handleFileChooser');
  });

  // Story: S1 a JavaScript dialog the in-page shim missed is answered off-screen instead of blocking the renderer
  // Asked: 2026-12-31 · Source: Opus epic re-review round 2 must-fix (#5061)
  // Catches: a native alert/confirm left open (hung surface) or accepted (destructive confirm auto-approved)
  it('dismisses missed JavaScript dialogs on the session they opened in, accepting only beforeunload', async() => {
    const { debuggerApi, scripts, emit } = await setup();
    debuggerApi.sendCommand.mockClear();
    emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete everything?' }, 'frame-3');
    await vi.waitFor(() => expect(scripts).toHaveLength(1));
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', { accept: false }, 'frame-3');
    expect(scripts[0]).toContain('"type":"native-confirm"');
    expect(scripts[0]).toContain('"result":false');

    emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
    await vi.waitFor(() => expect(scripts).toHaveLength(2));
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', { accept: true }, undefined);
    expect(scripts[1]).toContain('"type":"native-beforeunload"');
  });

  it('still records the dialog when the debugger already detached', async() => {
    const { debuggerApi, scripts, emit } = await setup();
    debuggerApi.sendCommand.mockClear();
    debuggerApi.attached = false;
    emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hi' });
    await vi.waitFor(() => expect(scripts).toHaveLength(1));
    expect(debuggerApi.sendCommand).not.toHaveBeenCalled();
  });
});

describe('Files surface renderer shim: pre-navigation install (round 2)', () => {
  class FakeDebugger {
    attached = true;
    readonly listeners: Array<(...args: any[]) => void> = [];
    readonly sendCommand = vi.fn(async(..._args: any[]) => ({}));
    isAttached() { return this.attached; }
    on(_event: string, listener: (...args: any[]) => void) { this.listeners.push(listener); }
    removeListener(_event: string, listener: (...args: any[]) => void) { this.listeners.splice(this.listeners.indexOf(listener), 1); }
  }
  const contents = () => { const debuggerApi = new FakeDebugger(); return { debuggerApi, wc: { isDestroyed: () => false, debugger: debuggerApi } as any }; };

  // Story: S1 the safety shim is in every document from its first script, before page code can call alert or the clipboard
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  // Catches: the shim injected only after load, leaving a window where early page script reaches real dialogs
  it('registers the shim for every new document and auto-attaches child targets paused', async() => {
    const { debuggerApi, wc } = contents();
    await new FilesSurfaceRendererShim().installCdpGuards(wc);
    const calls = debuggerApi.sendCommand.mock.calls.map(([method, params]) => [method, params]);
    expect(calls).toContainEqual(['Page.addScriptToEvaluateOnNewDocument', { source: await injectedScript() }]);
    expect(calls).toContainEqual(['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }]);
  });

  // Story: S1 dialogs inside out-of-process iframes are blocked too, and those frames are never left frozen
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): iframe dialogs
  // Catches: an OOPIF missing the shim, or a paused child target never resumed (frame hangs forever)
  it('installs the shim in an attached iframe target and always resumes it', async() => {
    const { debuggerApi, wc } = contents();
    await new FilesSurfaceRendererShim().installCdpGuards(wc);
    debuggerApi.sendCommand.mockClear();
    debuggerApi.listeners[0]({}, 'Target.attachedToTarget', { sessionId: 'frame-1', targetInfo: { type: 'iframe' } });
    await vi.waitFor(() => expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'frame-1'));
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Page.addScriptToEvaluateOnNewDocument', expect.objectContaining({ source: expect.any(String) }), 'frame-1');

    debuggerApi.sendCommand.mockClear();
    debuggerApi.sendCommand.mockImplementation(async(method: string) => { if (method !== 'Runtime.runIfWaitingForDebugger') throw new Error('unsupported'); return {}; });
    debuggerApi.listeners[0]({}, 'Target.attachedToTarget', { sessionId: 'worker-1', targetInfo: { type: 'worker' } });
    debuggerApi.listeners[0]({}, 'Target.attachedToTarget', { sessionId: 'frame-2', targetInfo: { type: 'iframe' } });
    await vi.waitFor(() => {
      expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'worker-1');
      expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'frame-2');
    });
  });

  // Story: S5 closing a surface leaves no CDP listener behind and installing twice adds no second one
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  it('is idempotent and removeCdpGuards detaches the listener and stops auto-attach', async() => {
    const { debuggerApi, wc } = contents();
    const shim = new FilesSurfaceRendererShim();
    await shim.installCdpGuards(wc);
    await shim.installCdpGuards(wc);
    expect(debuggerApi.listeners).toHaveLength(1);
    shim.removeCdpGuards(wc);
    await Promise.resolve();
    expect(debuggerApi.listeners).toHaveLength(0);
    expect(debuggerApi.sendCommand).toHaveBeenLastCalledWith('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, undefined);
  });
  // Story: Jonathon can close crashed Files surfaces without leaking their guard registration
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, no leaked slots; Opus MF-R2
  // Catches: destroyed WebContents debugger access throwing during cleanup or retaining the registration
  it('cleans destroyed contents without accessing the dead debugger', async() => {
    const { debuggerApi, wc } = contents();
    const shim = new FilesSurfaceRendererShim();
    await shim.installCdpGuards(wc);
    wc.isDestroyed = () => true;
    const remove = vi.spyOn(debuggerApi, 'removeListener').mockImplementation(() => { throw new Error('Object has been destroyed'); });
    debuggerApi.sendCommand.mockClear();
    expect(() => shim.removeCdpGuards(wc)).not.toThrow();
    expect(remove).not.toHaveBeenCalled();
    expect(debuggerApi.sendCommand).not.toHaveBeenCalled();
    // Reusing the synthetic wrapper must install anew: cleanup removed its registration.
    wc.isDestroyed = () => false;
    remove.mockRestore();
    await shim.installCdpGuards(wc);
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith('Page.enable', undefined, undefined);
  });

});

describe('bounded guards', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: nested prototype wrappers and duplicate page listeners on reinjection
  it('keeps prototype wrappers stable and records each blocked picker once', () => {
    const observer = vi.spyOn(window, 'MutationObserver');
    const listeners = vi.spyOn(document, 'addEventListener');
    const click = HTMLInputElement.prototype.click;
    const setAttribute = Element.prototype.setAttribute;
    new Function(script)(); new Function(script)();
    expect(HTMLInputElement.prototype.click).toBe(click);
    expect(Element.prototype.setAttribute).toBe(setAttribute);
    expect(observer).not.toHaveBeenCalled();
    expect(listeners).not.toHaveBeenCalled();
    observer.mockRestore(); listeners.mockRestore();
    surfaceState().dialogs.length = 0;
    const file = document.createElement('input'); file.type = 'file'; file.click();
    expect(surfaceState().dialogs).toHaveLength(1);
  });
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: paused iframe targets remaining frozen after a CDP timeout
  it('resumes an iframe after its installation command times out', async() => {
    vi.useFakeTimers();
    try {
      let listener: any;
      const sendCommand = vi.fn(async(..._args: any[]) => ({}));
      const wc = { isDestroyed: () => false, debugger: { isAttached: () => true, sendCommand, on: (_: string, fn: any) => { listener = fn; }, removeListener: vi.fn() } } as any;
      const shim = new FilesSurfaceRendererShim();
      await shim.installCdpGuards(wc);
      sendCommand.mockImplementation((method: string) => method === 'Page.enable' ? new Promise(() => {}) : Promise.resolve({}));
      listener({}, 'Target.attachedToTarget', { sessionId: 'hung', targetInfo: { type: 'iframe' } });
      await vi.advanceTimersByTimeAsync(4001);
      expect(sendCommand).toHaveBeenCalledWith('Runtime.runIfWaitingForDebugger', {}, 'hung');
      shim.removeCdpGuards(wc);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
