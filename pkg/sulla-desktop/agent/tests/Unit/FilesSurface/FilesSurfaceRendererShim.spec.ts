// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the exact script FilesSurfaceRendererShim injects into the hidden Files surface page (QA path, #5040/#5043).
import { beforeAll, describe, expect, it } from 'vitest';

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
