// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { DashboardPromptBridgeGuard } from '@pkg/main/dashboard/DashboardPromptBridgeGuard';
import { DashboardPromptBridgeIpc } from '@pkg/main/dashboard/DashboardPromptBridgeIpc';
import type { IpcRegistrar } from '@pkg/main/ipc/IpcController';

class FakeWebContents extends EventEmitter {
  readonly mainFrame: { url: string };

  constructor(frameUrl = 'app://./agent.html') {
    super();
    this.mainFrame = { url: frameUrl };
  }

  emitInput(type: string): void {
    this.emit('input-event', {}, { type });
  }
}

class FakeIpcRegistrar implements IpcRegistrar {
  readonly handlers = new Map<string, (...args: any[]) => any>();

  handle(channel: string, listener: (...args: any[]) => any): void {
    if (this.handlers.has(channel)) throw new Error(`duplicate handler ${ channel }`);
    this.handlers.set(channel, listener);
  }

  invoke(channel: string, ...args: any[]): any {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`missing handler ${ channel }`);

    return handler(...args);
  }
}

describe('DashboardPromptBridgeGuard', () => {
  // Story: Clicking a button inside a Sulla Files HTML dashboard sends a prompt only after a genuine post-load OS user gesture
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9, B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: onload auto-sends, pre-load pill clicks, synthetic clicks, non-gesture events, stale gestures, or gesture replay opening chats
  it('requires preview readiness and a fresh, genuine, single-use post-load OS gesture', () => {
    let now = 10_000;
    let synthetic = false;
    const guard = new DashboardPromptBridgeGuard(() => now, () => synthetic);
    const wc = new FakeWebContents();
    guard.attach(wc as any);

    // Before markReady, even with a gesture, dispatch is rejected.
    wc.emitInput('mouseUp');
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Hello' })).toEqual({
      ok: false,
      reason: 'preview-not-ready',
    });

    // markReady clears pre-load clicks (e.g., clicking the pinned start-page pill) so onload scripts are blocked (B3).
    guard.markReady(wc as any);
    now += 50;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Auto-fired on load' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // Non-gesture events (mouseMove/mouseWheel), non-activating key/mouse phases (mouseDown/keyUp/rawKeyDown, MF-3), and synthetic inputs cannot arm a gesture.
    for (const nonActivatingInput of ['mouseMove', 'mouseWheel', 'mouseDown', 'keyUp', 'rawKeyDown']) {
      wc.emitInput(nonActivatingInput);
      now += 10;
      expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: `Blocked ${ nonActivatingInput }` })).toEqual({
        ok:     false,
        reason: 'missing-user-gesture',
      });
    }
    synthetic = true;
    wc.emitInput('mouseUp');
    synthetic = false;
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Synthetic' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // Stale gesture (> 1000ms old) from a valid activating input (mouseUp) is rejected and cleared.
    wc.emitInput('mouseUp');
    now += DashboardPromptBridgeGuard.GESTURE_WINDOW_MS + 1;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Too late' })).toEqual({
      ok: false,
      reason: 'stale-user-gesture',
    });

    // Fresh genuine OS gesture authorizes exactly one dispatch; a replay on the same click is rejected.
    wc.emitInput('keyDown');
    now += 25;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: '  Analyze churn  ' })).toEqual({
      ok: true,
      prompt: 'Analyze churn',
      mode: 'new-chat',
    });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Replay on same click' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });
  });

  // Story: Malformed, oversized, control-character, or unknown dashboard actions are rejected before opening a chat (B3)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: oversized prompts (>4000 chars), unknown actions, invalid modes, or C0/DEL control chars passing the bridge guard
  it('rejects oversized prompts, unknown actions, invalid modes, disallowed control chars, and malformed payloads', () => {
    let now = 20_000;
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const wc = new FakeWebContents();
    guard.attach(wc as any);
    guard.markReady(wc as any);
    now += 10;
    wc.emitInput('mouseUp');
    now += 10;

    expect(guard.validateAndConsume(wc as any, null)).toEqual({ ok: false, reason: 'invalid-payload' });
    expect(guard.validateAndConsume(wc as any, [])).toEqual({ ok: false, reason: 'invalid-payload' });
    expect(guard.validateAndConsume(wc as any, { action: 'exec-shell', prompt: 'rm -rf /' })).toEqual({ ok: false, reason: 'invalid-action' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 123 })).toEqual({ ok: false, reason: 'invalid-prompt' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'bad\x00byte' })).toEqual({ ok: false, reason: 'invalid-characters' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: '   \n\t  ' })).toEqual({ ok: false, reason: 'empty-prompt' });
    expect(guard.validateAndConsume(wc as any, {
      action: 'send-prompt',
      prompt: 'a'.repeat(DashboardPromptBridgeGuard.MAX_PROMPT_LENGTH + 1),
    })).toEqual({ ok: false, reason: 'prompt-too-long' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Hi', mode: 'silent' })).toEqual({ ok: false, reason: 'invalid-mode' });

    // Valid multiline prompt with tabs/newlines at exact max length still succeeds (failed schema checks did not consume the gesture).
    const maxPrompt = `${ 'a'.repeat(3997) }\n\tb`;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: maxPrompt, mode: 'prefill' })).toEqual({
      ok: true,
      prompt: maxPrompt,
      mode: 'prefill',
    });
  });

  // Story: Rate limiting and cooldown stop hostile HTML dashboards from flooding Jonathon with chat tabs
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9, B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: burst dispatches bypassing the 1s cooldown or 5-per-minute window cap, or state leaking after WebContents destruction
  it('enforces cooldown and 5-per-minute burst rate limits and cleans up on destroyed', () => {
    let now = 30_000;
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const wc = new FakeWebContents();
    guard.attach(wc as any);
    guard.markReady(wc as any);

    // First dispatch succeeds.
    now += 10;
    wc.emitInput('mouseUp');
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Prompt 1' }).ok).toBe(true);

    // Second dispatch inside 1s cooldown is rejected even with a fresh OS click.
    now += 200;
    wc.emitInput('mouseUp');
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Too fast' })).toEqual({
      ok: false,
      reason: 'cooldown',
    });

    // Dispatches 2..5 spaced > 1s apart succeed.
    for (let i = 2; i <= DashboardPromptBridgeGuard.MAX_DISPATCHES_PER_WINDOW; i++) {
      now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
      wc.emitInput('mouseUp');
      now += 10;
      expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: `Prompt ${ i }` }).ok).toBe(true);
    }

    // 6th dispatch within 60s window is rate-limited.
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    wc.emitInput('mouseUp');
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Prompt 6' })).toEqual({
      ok: false,
      reason: 'rate-limited',
    });

    // After the 60s sliding window rolls past the oldest dispatch, dispatch succeeds again.
    now += DashboardPromptBridgeGuard.RATE_WINDOW_MS;
    wc.emitInput('mouseUp');
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Recovered' }).ok).toBe(true);

    // Destroying the WebContents clears readiness and gesture state.
    wc.emit('destroyed');
    now += 10;
    wc.emitInput('mouseUp');
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'After destroy' })).toEqual({
      ok: false,
      reason: 'preview-not-ready',
    });
  });
});

describe('DashboardPromptBridgeIpc', () => {
  // Story: Only trusted app main frames can invoke dashboard-action IPC and open chat tabs in their owning window
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9, B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: subframes, preview origins, non-app windows, or destroyed owner windows bypassing IPC trust checks
  it('blocks untrusted callers and missing/destroyed owners while routing valid prompts to the owning window', () => {
    let now = 50_000;
    const ipc = new FakeIpcRegistrar();
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const appWc = new FakeWebContents('app://./agent.html');
    const previewWc = new FakeWebContents('sulla-files-preview://tok-1/index.html');
    const sendToOwner = vi.fn();
    let owner: any = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };

    const controller = new DashboardPromptBridgeIpc(ipc, guard, {
      isAppWindow:        sender => sender === (appWc as any),
      resolveOwnerWindow: () => owner,
      attachWebContents:  attach => attach(appWc as any),
      sendToOwner,
    });
    controller.register();
    controller.register(); // idempotent

    // Untrusted callers: non-app window, subframe, and preview-scheme URL are all rejected.
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: previewWc, senderFrame: previewWc.mainFrame }, { action: 'send-prompt', prompt: 'Hi' }))
      .toEqual({ ok: false, reason: 'untrusted-sender' });
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: appWc, senderFrame: { url: 'app://./subframe.html' } }, { action: 'send-prompt', prompt: 'Hi' }))
      .toEqual({ ok: false, reason: 'untrusted-sender' });

    // mark-ready from an untrusted caller is ignored.
    ipc.invoke('dashboard-action:mark-ready', { sender: previewWc, senderFrame: previewWc.mainFrame });
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: appWc, senderFrame: appWc.mainFrame }, { action: 'send-prompt', prompt: 'Hi' }))
      .toEqual({ ok: false, reason: 'preview-not-ready' });

    // Valid trusted caller with gesture forwards to owner window.
    ipc.invoke('dashboard-action:mark-ready', { sender: appWc, senderFrame: appWc.mainFrame });
    now += 10;
    appWc.emitInput('mouseUp');
    now += 10;
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: appWc, senderFrame: appWc.mainFrame }, {
      action: 'send-prompt',
      prompt: 'Check weekly KPIs',
      mode: 'new-chat',
    })).toEqual({ ok: true });
    expect(sendToOwner).toHaveBeenCalledExactlyOnceWith(owner, 'internal-tab-view:open-workspace-tab', {
      mode:              'chat',
      initialPrompt:     'Check weekly KPIs',
      initialPromptMode: 'new-chat',
    });

    // Missing or destroyed owner window returns no-owner-window cleanly.
    owner = { isDestroyed: () => true, webContents: { isDestroyed: () => false, send: vi.fn() } };
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    appWc.emitInput('mouseUp');
    now += 10;
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: appWc, senderFrame: appWc.mainFrame }, {
      action: 'send-prompt',
      prompt: 'Owner gone',
    })).toEqual({ ok: false, reason: 'no-owner-window' });
  });
});
