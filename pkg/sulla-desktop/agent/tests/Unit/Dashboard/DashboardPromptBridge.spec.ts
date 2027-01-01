// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { DashboardPromptBridgeGuard } from '@pkg/main/dashboard/DashboardPromptBridgeGuard';
import { DashboardPromptBridgeIpc } from '@pkg/main/dashboard/DashboardPromptBridgeIpc';
import type { IpcRegistrar } from '@pkg/main/ipc/IpcController';

class FakeWebContents extends EventEmitter {
  readonly mainFrame: {
    url:              string;
    processId?:       number;
    framesInSubtree?: Array<{ processId?: number; url?: string }>;
  };

  private destroyed = false;

  constructor(
    frameUrl = 'app://./agent.html',
    options: { processId?: number; framesInSubtree?: Array<{ processId?: number; url?: string }> } = {},
  ) {
    super();
    this.mainFrame = {
      url: frameUrl,
      ...(options.processId !== undefined ? { processId: options.processId } : {}),
      ...(options.framesInSubtree !== undefined ? { framesInSubtree: options.framesInSubtree } : {}),
    };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  setDestroyed(value: boolean): void {
    this.destroyed = value;
  }

  emitInput(type: string, extra: Record<string, unknown> = {}): void {
    this.emit('input-event', {}, { type, ...extra });
  }

  emitBeforeMouse(
    mouse: { type: string; button?: string },
    event: { defaultPrevented?: boolean } = {},
  ): void {
    this.emit('before-mouse-event', event, mouse);
  }

  emitBeforeInput(
    input: {
      type:          string;
      key?:          string;
      isAutoRepeat?: boolean;
      meta?:         boolean;
      control?:      boolean;
      alt?:          boolean;
    },
    event: { defaultPrevented?: boolean } = {},
  ): void {
    this.emit('before-input-event', event, input);
  }
}

function createOopifWebContents(
  childUrl = 'sulla-files-preview://tok-1/index.html',
  options: { mainProcessId?: number; childProcessId?: number; frameUrl?: string } = {},
): FakeWebContents {
  const mainProcessId = options.mainProcessId ?? 10;
  const childProcessId = options.childProcessId ?? 20;

  return new FakeWebContents(options.frameUrl ?? 'app://./agent.html', {
    processId:       mainProcessId,
    framesInSubtree: [{ processId: childProcessId, url: childUrl }],
  });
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

  // Story: Jonathon can click or keyboard-activate quick-action buttons inside cross-process OOPIF HTML dashboards (sulla-files-preview:// & cross-process about:srcdoc)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, MORNING-REPORT-BRIEF.md, ACCEPTANCE-start-page-pills.md (A9), ACCEPTANCE-morning-report.md (M5)
  // Catches: OOPIF mouseUp/Enter/Space/held-Space gestures being dropped with missing-user-gesture, or expired/pre-ready Space holds being wrongly accepted
  it('authorizes new-chat and prefill prompts from OS left click and keyboard Enter/Space/held-Space inside OOPIF preview frames', () => {
    let now = 40_000;
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const wc = createOopifWebContents('sulla-files-preview://tok-m5/index.html');
    guard.attach(wc as any);
    guard.markReady(wc as any);

    // Same-ms post-markReady OOPIF left click authorizes prefill (inputTs >= readyTs).
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Morning priorities', mode: 'prefill' })).toEqual({
      ok: true,
      prompt: 'Morning priorities',
      mode: 'prefill',
    });

    // Real OOPIF left click without main-frame input-event authorizes new-chat.
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    now += 20;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Run morning check-in', mode: 'new-chat' })).toEqual({
      ok: true,
      prompt: 'Run morning check-in',
      mode: 'new-chat',
    });

    // Unmodified non-repeat Enter keyDown authorizes dispatch; auto-repeat Enter does not.
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    wc.emitBeforeInput({ type: 'keyDown', key: 'Enter', isAutoRepeat: true });
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Auto repeat Enter' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });
    wc.emitBeforeInput({ type: 'keyDown', key: 'Enter' });
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Enter quick action' })).toEqual({
      ok: true,
      prompt: 'Enter quick action',
      mode: 'new-chat',
    });

    // Unmodified Space keyDown authorizes dispatch.
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    wc.emitBeforeInput({ type: 'keyDown', key: ' ' });
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Space quick action' })).toEqual({
      ok: true,
      prompt: 'Space quick action',
      mode: 'new-chat',
    });

    // Held Space released at exact 5000ms limit re-arms on keyUp and authorizes dispatch.
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    wc.emitBeforeInput({ type: 'keyDown', key: ' ' });
    now += DashboardPromptBridgeGuard.SPACE_HOLD_MAX_MS;
    wc.emitBeforeInput({ type: 'keyUp', key: ' ' });
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Held Space 5s' })).toEqual({
      ok: true,
      prompt: 'Held Space 5s',
      mode: 'new-chat',
    });

    // Held Space exceeding 5000ms (5001ms) does NOT re-arm on keyUp (stale keyDown is rejected).
    now += DashboardPromptBridgeGuard.RATE_WINDOW_MS;
    wc.emitBeforeInput({ type: 'keyDown', key: ' ' });
    now += DashboardPromptBridgeGuard.SPACE_HOLD_MAX_MS + 1;
    wc.emitBeforeInput({ type: 'keyUp', key: ' ' });
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Held Space > 5s' })).toEqual({
      ok: false,
      reason: 'stale-user-gesture',
    });

    // Space pressed before markReady cannot authorize via post-ready keyUp.
    now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
    wc.emitBeforeInput({ type: 'keyDown', key: ' ' });
    now += 20;
    guard.markReady(wc as any);
    now += 20;
    wc.emitBeforeInput({ type: 'keyUp', key: ' ' });
    now += 10;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Pre-ready Space hold' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });
  });

  // Story: macOS AXPress accessibility activation inside a focused OOPIF dashboard dispatches a prompt while blocking timer replay for 5500ms
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, MORNING-REPORT-BRIEF.md, ACCEPTANCE-morning-report.md (M5)
  // Catches: Path 2 AXPress failing on sulla-files-preview:// or cross-process about:srcdoc#section, or allowing replay inside the 5500ms taint window
  it('authorizes untainted macOS AXPress fallback on focused OOPIF preview and about:srcdoc#section frames and enforces 5500ms replay taint', () => {
    let now = 50_000;
    let synthetic = false;
    const guard = new DashboardPromptBridgeGuard(() => now, () => synthetic);
    const previewWc = createOopifWebContents('sulla-files-preview://tok-ax/index.html');
    guard.markReady(previewWc as any);

    // Requires both userActivationActive and iframeFocused and non-synthetic input.
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'No focus' }, { userActivationActive: true, iframeFocused: false }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'No activation' }, { userActivationActive: false, iframeFocused: true }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });
    synthetic = true;
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'Synthetic AX' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });
    synthetic = false;

    // Untainted AXPress on live OOPIF sulla-files-preview:// succeeds.
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'AXPress 1' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: true, prompt: 'AXPress 1', mode: 'new-chat' });

    // Timer replay inside 5500ms fallback taint window (even past 1s cooldown and at exact 5500ms boundary) is blocked.
    now += 1_500;
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'AXPress replay 1500ms' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });
    now = 50_000 + DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS;
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'AXPress replay 5500ms' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });

    // Past 5500ms taint window, a fresh AXPress succeeds on cross-process about:srcdoc#section.
    const srcdocWc = createOopifWebContents('about:srcdoc#section');
    guard.markReady(srcdocWc as any);
    now += 1;
    expect(guard.validateAndConsume(previewWc as any, { action: 'send-prompt', prompt: 'AXPress 2' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: true, prompt: 'AXPress 2', mode: 'new-chat' });
    expect(guard.validateAndConsume(srcdocWc as any, { action: 'send-prompt', prompt: 'AXPress srcdoc', mode: 'prefill' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: true, prompt: 'AXPress srcdoc', mode: 'prefill' });

    // Same-process about:srcdoc and non-matching about:srcdoc-evil cannot use Path 2 OOPIF fallback.
    const sameProcWc = createOopifWebContents('about:srcdoc', { mainProcessId: 10, childProcessId: 10 });
    const evilSrcdocWc = createOopifWebContents('about:srcdoc-evil');
    guard.markReady(sameProcWc as any);
    guard.markReady(evilSrcdocWc as any);
    expect(guard.validateAndConsume(sameProcWc as any, { action: 'send-prompt', prompt: 'Same process AX' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });
    expect(guard.validateAndConsume(evilSrcdocWc as any, { action: 'send-prompt', prompt: 'Evil srcdoc AX' }, { userActivationActive: true, iframeFocused: true }))
      .toEqual({ ok: false, reason: 'missing-user-gesture' });
  });

  // Story: Same-process about:srcdoc dashboards and legacy input-event callers keep working while filtering out right/middle clicks and modified keys (A9)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, ACCEPTANCE-start-page-pills.md (A9)
  // Catches: same-process about:srcdoc breaking after OOPIF changes, or right/middle clicks and Cmd+Enter arming gestures
  it('supports filtered input-event gestures for same-process about:srcdoc while rejecting right/middle clicks and modified keys', () => {
    let now = 60_000;
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const sameProcWc = createOopifWebContents('about:srcdoc', { mainProcessId: 10, childProcessId: 10 });
    expect(guard.hasOopifPreviewFrame(sameProcWc as any)).toBe(false);
    guard.markReady(sameProcWc as any);

    // Rejected same-process inputs: right/middle click, Cmd/Ctrl/Alt+Enter, auto-repeat, non-activating key 'a'.
    const blockedInputs: Array<[string, Record<string, unknown>]> = [
      ['mouseUp', { button: 'right' }],
      ['mouseUp', { button: 'middle' }],
      ['keyDown', { key: 'Enter', meta: true }],
      ['keyDown', { key: 'Enter', control: true }],
      ['keyDown', { key: 'Enter', alt: true }],
      ['keyDown', { key: 'Enter', isAutoRepeat: true }],
      ['keyDown', { key: 'a' }],
    ];
    for (const [type, extra] of blockedInputs) {
      now += 20;
      sameProcWc.emitInput(type, extra);
      now += 10;
      expect(guard.validateAndConsume(sameProcWc as any, { action: 'send-prompt', prompt: `Blocked ${ type }` })).toEqual({
        ok: false,
        reason: 'missing-user-gesture',
      });
    }

    // Accepted same-process inputs: left mouseUp, undefined-button mouseUp, Enter, Space, undefined-key keyDown.
    const allowedInputs: Array<[string, Record<string, unknown>]> = [
      ['mouseUp', { button: 'left' }],
      ['mouseUp', {}],
      ['keyDown', { key: 'Enter' }],
      ['keyDown', { key: ' ' }],
      ['keyDown', {}],
    ];
    for (const [index, [type, extra]] of allowedInputs.entries()) {
      now += DashboardPromptBridgeGuard.MIN_COOLDOWN_MS + 50;
      sameProcWc.emitInput(type, extra);
      now += 10;
      expect(guard.validateAndConsume(sameProcWc as any, { action: 'send-prompt', prompt: `Allowed ${ index }` })).toEqual({
        ok: true,
        prompt: `Allowed ${ index }`,
        mode: 'new-chat',
      });
    }
  });

  // Story: Host-chrome clicks, host-chrome Space releases, defaultPrevented events, and DEL control characters must stay blocked with a 0ms race window (B3)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, ACCEPTANCE-start-page-pills.md (B3)
  // Catches: host-chrome input piggybacking into a sandboxed dashboard, prevented events arming Path 1 or bypassing Path 2 taint, or DEL bytes slipping past validation
  it('synchronously clears OOPIF candidates on main-frame input-event, blocks defaultPrevented events, and rejects DEL control characters', () => {
    let now = 70_000;
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const wc = createOopifWebContents('sulla-files-preview://tok-b3/index.html');
    guard.markReady(wc as any);

    // Host-chrome left click: before-mouse-event then synchronous main-frame input-event (0ms delta) clears candidate.
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    wc.emitInput('mouseUp', { button: 'left' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Host click hijack' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // Host-chrome Space release: even if Space keyDown was recorded, main-frame keyUp clears both candidate and pendingSpaceKeyDownAt.
    now += 50;
    wc.emitBeforeInput({ type: 'keyDown', key: ' ' });
    wc.emitBeforeInput({ type: 'keyUp', key: ' ' });
    wc.emitInput('keyUp', { key: ' ' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Host Space keyUp hijack' })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // event.defaultPrevented on before-mouse-event never arms Path 1 and still taints Path 2.
    now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS + 100;
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' }, { defaultPrevented: true });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Prevented mouse' }, { userActivationActive: true, iframeFocused: true })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // event.defaultPrevented on before-input-event never arms Path 1 and still taints Path 2.
    now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS + 100;
    wc.emitBeforeInput({ type: 'keyDown', key: 'Enter' }, { defaultPrevented: true });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Prevented Enter' }, { userActivationActive: true, iframeFocused: true })).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // DEL (0x7f) control character is rejected.
    now += 10;
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'bad\x7fdel' })).toEqual({
      ok: false,
      reason: 'invalid-characters',
    });
  });

  // Story: Universal 5500ms OS input taint (preserved across markReady) prevents OS gestures from escalating into Path 2 AXPress fallback (B3)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, ACCEPTANCE-start-page-pills.md (B3)
  // Catches: 1-click double-dip at 1050ms, stale-gesture retry at 1510ms, ignored/modifier/right/middle input, or host-chrome click across markReady escalating into Path 2
  it('blocks Path 2 escalation for 5500ms after any OS input including double-dip, stale retry, ignored/right/middle inputs, and markReady reload', () => {
    let now = 80_000;
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const wc = createOopifWebContents('sulla-files-preview://tok-taint/index.html');
    const axHost = { userActivationActive: true, iframeFocused: true };
    guard.markReady(wc as any);

    // (a) 1-click double-dip: Path 1 consumes click at t=0, Path 2 at t=1050ms (past 1s cooldown) is blocked by 5500ms OS taint.
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'First click' }, axHost).ok).toBe(true);
    now += 1_050;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Double-dip via Path 2' }, axHost)).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });

    // (b) Stale-gesture retry: OOPIF click at t=0, attempt at t=1510ms (>1s gesture window, <5.5s taint) returns stale-user-gesture and blocks Path 2.
    now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS + 100;
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    now += 1_510;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Stale retry via Path 2' }, axHost)).toEqual({
      ok: false,
      reason: 'stale-user-gesture',
    });

    // (c) Ignored key ('a'), modifier key (Cmd+Enter), right click, and middle click each taint Path 2 for 5500ms.
    const taintEvents: Array<() => void> = [
      () => wc.emitBeforeInput({ type: 'keyDown', key: 'a' }),
      () => wc.emitBeforeInput({ type: 'keyDown', key: 'Enter', meta: true }),
      () => wc.emitBeforeMouse({ type: 'mouseUp', button: 'right' }),
      () => wc.emitBeforeMouse({ type: 'mouseUp', button: 'middle' }),
    ];
    for (const trigger of taintEvents) {
      now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS + 100;
      trigger();
      now += 20;
      expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Escalated input' }, axHost)).toEqual({
        ok: false,
        reason: 'missing-user-gesture',
      });
    }

    // (d) Host-chrome click followed by markReady preserves OS taint across markReady until >5500ms elapse.
    now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS + 100;
    wc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    wc.emitInput('mouseUp', { button: 'left' });
    now += 100;
    guard.markReady(wc as any);
    now += 100;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Post-markReady host taint' }, axHost)).toEqual({
      ok: false,
      reason: 'missing-user-gesture',
    });
    now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS;
    expect(guard.validateAndConsume(wc as any, { action: 'send-prompt', prompt: 'Untainted after 5500ms' }, axHost)).toEqual({
      ok: true,
      prompt: 'Untainted after 5500ms',
      mode: 'new-chat',
    });
  });

  // Story: Guard frame detection and listener teardown never crash on destroyed or minimal WebContents implementations (B3)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, ACCEPTANCE-start-page-pills.md (B3)
  // Catches: throwing on destroyed WebContents, missing processId, or mocks lacking removeListener/off, or leaking listeners after clear()
  it('returns false safely in hasOopifPreviewFrame for destroyed/incomplete WebContents and detaches listeners cleanly in clear()', () => {
    const guard = new DashboardPromptBridgeGuard(() => 90_000, () => false);

    // Destroyed WebContents -> false.
    const destroyedWc = createOopifWebContents('sulla-files-preview://tok-dead/index.html');
    destroyedWc.setDestroyed(true);
    expect(guard.hasOopifPreviewFrame(destroyedWc as any)).toBe(false);

    // Missing mainFrame / missing processId / non-array framesInSubtree -> false.
    expect(guard.hasOopifPreviewFrame({ on: vi.fn() } as any)).toBe(false);
    expect(guard.hasOopifPreviewFrame({ mainFrame: { url: 'app://./agent.html' }, on: vi.fn() } as any)).toBe(false);
    expect(guard.hasOopifPreviewFrame({ mainFrame: { processId: 1, framesInSubtree: null as any }, on: vi.fn() } as any)).toBe(false);
    expect(guard.hasOopifPreviewFrame({ mainFrame: { processId: 1, framesInSubtree: [{ url: 'sulla-files-preview://tok/index.html' }] }, on: vi.fn() } as any)).toBe(false);

    // Full EventEmitter mock: clear() detaches all 4 listeners.
    const eeWc = createOopifWebContents();
    guard.attach(eeWc as any);
    expect(eeWc.listenerCount('before-mouse-event')).toBe(1);
    expect(eeWc.listenerCount('before-input-event')).toBe(1);
    expect(eeWc.listenerCount('input-event')).toBe(1);
    expect(eeWc.listenerCount('destroyed')).toBe(1);
    guard.clear(eeWc as any);
    expect(eeWc.listenerCount('before-mouse-event')).toBe(0);
    expect(eeWc.listenerCount('before-input-event')).toBe(0);
    expect(eeWc.listenerCount('input-event')).toBe(0);
    expect(eeWc.listenerCount('destroyed')).toBe(0);

    // off()-only mock (no removeListener): clear() calls off() for all 4 events.
    const offSpy = vi.fn();
    const offOnlyWc = { on: vi.fn(), once: vi.fn(), off: offSpy };
    guard.attach(offOnlyWc as any);
    guard.clear(offOnlyWc as any);
    expect(offSpy).toHaveBeenCalledTimes(4);

    // Minimal { on, once } mock without removeListener or off: clear() does not throw.
    const minimalWc = { on: vi.fn(), once: vi.fn() };
    guard.attach(minimalWc as any);
    expect(() => guard.clear(minimalWc as any)).not.toThrow();
  });
});

describe('DashboardPromptBridgeIpc', () => {
  // Story: S1 an agent driving the hidden Files surface can never start or prefill a chat in the human's window
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): dashboard send-prompt from the hidden surface
  // Catches: a click the agent sends into the hidden surface counting as a human gesture and opening a chat tab with an agent-chosen prompt
  it('refuses send-prompt from a hidden Files surface even with a real gesture, a ready preview and an app main frame', () => {
    // risk: permissions (agent impersonating the human's gesture)
    let now = 70_000;
    const ipc = new FakeIpcRegistrar();
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const surfaceWc = new FakeWebContents('app://./agent.html');
    const humanWc = new FakeWebContents('app://./agent.html');
    const sendToOwner = vi.fn();
    const warn = vi.fn();
    const owner: any = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
    const controller = new DashboardPromptBridgeIpc(ipc, guard, {
      isAppWindow:        () => true,
      isHiddenSurface:    sender => sender === (surfaceWc as any),
      resolveOwnerWindow: () => owner,
      attachWebContents:  attach => { attach(surfaceWc as any); attach(humanWc as any); },
      sendToOwner,
      warn,
    });
    controller.register();

    ipc.invoke('dashboard-action:mark-ready', { sender: surfaceWc, senderFrame: surfaceWc.mainFrame });
    now += 10;
    surfaceWc.emitInput('mouseUp');
    now += 10;
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: surfaceWc, senderFrame: surfaceWc.mainFrame }, { action: 'send-prompt', prompt: 'agent text', mode: 'new-chat' }))
      .toEqual({ ok: false, reason: 'hidden-surface' });
    expect(sendToOwner).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('agent text');

    // The human's own window is unaffected.
    ipc.invoke('dashboard-action:mark-ready', { sender: humanWc, senderFrame: humanWc.mainFrame });
    now += 10;
    humanWc.emitInput('mouseUp');
    now += 10;
    expect(ipc.invoke('dashboard-action:send-prompt', { sender: humanWc, senderFrame: humanWc.mainFrame }, { action: 'send-prompt', prompt: 'human text', mode: 'new-chat' }))
      .toEqual({ ok: true });
    expect(sendToOwner).toHaveBeenCalledTimes(1);
  });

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

  // Story: DashboardPromptBridgeIpc resolves owner windows before consuming gestures, normalizes hostContext, logs concise warnings without prompt text, and routes InternalTabView senders
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, MORNING-REPORT-BRIEF.md, ACCEPTANCE-start-page-pills.md (A9), ACCEPTANCE-morning-report.md (M5)
  // Catches: no-owner-window burning gesture/cooldown slots, prompt text leaking into main-process logs, spoofed hostContext bypassing Path 2, or InternalTabView failing to hand off to its owning BrowserWindow
  it('checks owner before consuming gesture/cooldown, normalizes hostContext, logs redacted warnings, and dispatches for InternalTabView senders', () => {
    let now = 95_000;
    const ipc = new FakeIpcRegistrar();
    const guard = new DashboardPromptBridgeGuard(() => now, () => false);
    const tabViewWc = createOopifWebContents('sulla-files-preview://tok-hop3/index.html', {
      frameUrl: 'app://./agent.html?windowKey=main&tabHost=1',
    });
    const nonAgentWc = createOopifWebContents('sulla-files-preview://tok-other/index.html', {
      frameUrl: 'app://./settings.html',
    });
    const ownerSend = vi.fn();
    const liveOwner: any = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: ownerSend } };
    let resolvedOwner: any = null;
    const warn = vi.fn();

    const controller = new DashboardPromptBridgeIpc(ipc, guard, {
      // Mirrors MainIpcControllersProvider alignment: only agent/tab-view senders are trusted app windows.
      isAppWindow:        sender => sender === (tabViewWc as any),
      resolveOwnerWindow: sender => (sender === (tabViewWc as any) ? resolvedOwner : null),
      attachWebContents:  attach => attach(tabViewWc as any),
      warn,
    });
    controller.register();

    const secretPrompt = 'CONFIDENTIAL_PROMPT_SECRET_999';

    // Non-agent window is rejected as untrusted-sender and warning never includes prompt text.
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: nonAgentWc, senderFrame: nonAgentWc.mainFrame },
      { action: 'send-prompt', prompt: secretPrompt },
    )).toEqual({ ok: false, reason: 'untrusted-sender' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('untrusted-sender');
    expect(warn.mock.calls[0][0]).not.toContain(secretPrompt);

    // Owner check runs BEFORE validateAndConsume: a transient null owner returns no-owner-window without consuming the armed gesture or cooldown.
    ipc.invoke('dashboard-action:mark-ready', { sender: tabViewWc, senderFrame: tabViewWc.mainFrame });
    now += 10;
    tabViewWc.emitBeforeMouse({ type: 'mouseUp', button: 'left' });
    now += 10;
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: tabViewWc, senderFrame: tabViewWc.mainFrame },
      { action: 'send-prompt', prompt: secretPrompt, mode: 'prefill' },
    )).toEqual({ ok: false, reason: 'no-owner-window' });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('no-owner-window');
    expect(warn.mock.calls[1][0]).not.toContain(secretPrompt);

    // Immediately restoring the owner window allows the SAME gesture to succeed and dispatch via owner.webContents.send.
    resolvedOwner = liveOwner;
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: tabViewWc, senderFrame: tabViewWc.mainFrame },
      { action: 'send-prompt', prompt: secretPrompt, mode: 'prefill' },
    )).toEqual({ ok: true });
    expect(ownerSend).toHaveBeenCalledExactlyOnceWith('internal-tab-view:open-workspace-tab', {
      mode:              'chat',
      initialPrompt:     secretPrompt,
      initialPromptMode: 'prefill',
    });

    // Guard rejection warning logs reason only and never leaks prompt text.
    warn.mockClear();
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: tabViewWc, senderFrame: tabViewWc.mainFrame },
      { action: 'send-prompt', prompt: secretPrompt },
    )).toEqual({ ok: false, reason: 'missing-user-gesture' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('missing-user-gesture');
    expect(warn.mock.calls[0][0]).not.toContain(secretPrompt);

    // hostContext normalization rejects non-boolean truthy values and arrays, and passes strict booleans for untainted Path 2 AXPress.
    now += DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS + 100;
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: tabViewWc, senderFrame: tabViewWc.mainFrame },
      { action: 'send-prompt', prompt: 'Spoofed strings' },
      { userActivationActive: 'true', iframeFocused: 1 },
    )).toEqual({ ok: false, reason: 'missing-user-gesture' });
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: tabViewWc, senderFrame: tabViewWc.mainFrame },
      { action: 'send-prompt', prompt: 'Spoofed array' },
      [],
    )).toEqual({ ok: false, reason: 'missing-user-gesture' });
    expect(ipc.invoke(
      'dashboard-action:send-prompt',
      { sender: tabViewWc, senderFrame: tabViewWc.mainFrame },
      { action: 'send-prompt', prompt: 'AXPress via IPC', mode: 'new-chat' },
      { userActivationActive: true, iframeFocused: true },
    )).toEqual({ ok: true });
    expect(ownerSend).toHaveBeenCalledTimes(2);
    expect(ownerSend).toHaveBeenLastCalledWith('internal-tab-view:open-workspace-tab', {
      mode:              'chat',
      initialPrompt:     'AXPress via IPC',
      initialPromptMode: 'new-chat',
    });
  });
});
