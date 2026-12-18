// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WebContents } from 'electron';

import { isRecentSyntheticInput } from '@pkg/main/browserTabs/syntheticInput';

export type DashboardPromptMode = 'new-chat' | 'prefill';

export type DashboardPromptValidationResult =
  | { ok: true; prompt: string; mode: DashboardPromptMode }
  | { ok: false; reason: string };

export interface DashboardPromptBridgeHostContext {
  userActivationActive: boolean;
  iframeFocused:        boolean;
}

export interface DashboardFrameLike {
  readonly processId?: number;
  readonly url?:       string;
}

export interface DashboardWebContentsLike {
  isDestroyed?(): boolean;
  readonly mainFrame?: {
    readonly processId?:       number;
    readonly url?:             string;
    readonly framesInSubtree?: ReadonlyArray<DashboardFrameLike>;
  } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once?(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

interface AttachedWebContentsListeners {
  readonly onBeforeMouse: (...args: any[]) => void;
  readonly onBeforeInput: (...args: any[]) => void;
  readonly onInputEvent:  (...args: any[]) => void;
  readonly onDestroyed:   () => void;
}

/**
 * Main-process gesture, schema, and rate-limit guard for the one-way
 * Sulla Files HTML dashboard prompt bridge.
 *
 * Uses a two-path authorization model so cross-origin sandboxed preview OOPIFs
 * (`sulla-files-preview://` / cross-process `about:srcdoc`) work reliably while
 * blocking host-chrome piggybacking, synthetic input, and onload auto-sends:
 * - Path 1: Electron `before-mouse-event` / `before-input-event` (all RWHs,
 *   including OOPIFs), paired with synchronous main-frame `input-event`
 *   cancellation when an OOPIF preview frame is present (0ms race window).
 * - Path 2: Untainted host User Activation v2 + focused OOPIF fallback for
 *   accessibility actions (e.g. macOS `AXPress`) that bypass OS mouse/key hooks.
 */
export class DashboardPromptBridgeGuard {
  static readonly MAX_PROMPT_LENGTH = 4_000;
  static readonly GESTURE_WINDOW_MS = 1_000;
  static readonly SPACE_HOLD_MAX_MS = 5_000;
  static readonly USER_ACTIVATION_TAINT_MS = 5_500;
  static readonly RATE_WINDOW_MS = 60_000;
  static readonly MAX_DISPATCHES_PER_WINDOW = 5;
  static readonly MIN_COOLDOWN_MS = 1_000;

  private static readonly MAIN_FRAME_INPUT_TYPES: ReadonlySet<string> = new Set([
    'mouseDown',
    'mouseUp',
    'keyDown',
    'rawKeyDown',
    'keyUp',
    'char',
  ]);

  private readonly attachedListeners = new WeakMap<DashboardWebContentsLike, AttachedWebContentsListeners>();
  private readonly lastOopifInputAt = new WeakMap<DashboardWebContentsLike, number>();
  private readonly pendingSpaceKeyDownAt = new WeakMap<DashboardWebContentsLike, number>();
  private readonly lastAnyOsInputAt = new WeakMap<DashboardWebContentsLike, number>();
  private readonly lastUserActivationFallbackAt = new WeakMap<DashboardWebContentsLike, number>();
  private readonly readyAt = new WeakMap<DashboardWebContentsLike, number>();
  private readonly dispatchTimestamps = new WeakMap<DashboardWebContentsLike, number[]>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly isSyntheticInput: (wc: DashboardWebContentsLike, now: number) => boolean = (wc, now) => isRecentSyntheticInput(wc as WebContents, now),
  ) {}

  /** True when the WebContents currently hosts a cross-process preview OOPIF. */
  hasOopifPreviewFrame(wc: DashboardWebContentsLike): boolean {
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
      return false;
    }
    const main = wc.mainFrame;
    if (!main || typeof main.processId !== 'number') {
      return false;
    }
    const frames = main.framesInSubtree;
    if (!Array.isArray(frames)) {
      return false;
    }
    return frames.some(frame =>
      Boolean(frame)
      && frame !== main
      && typeof frame.processId === 'number'
      && frame.processId !== main.processId
      && (/^sulla-files-preview:/i.test(frame.url || '') || /^about:srcdoc(?:[?#]|$)/i.test(frame.url || '')),
    );
  }

  /** Observe genuine OS input events on a WebContents and clean up on destruction. */
  attach(wc: DashboardWebContentsLike): void {
    if (!wc || this.attachedListeners.has(wc)) return;

    const onBeforeMouse = (
      event?: { defaultPrevented?: boolean },
      mouse?: { type?: unknown; button?: unknown },
    ): void => {
      if (mouse?.type !== 'mouseDown' && mouse?.type !== 'mouseUp') return;
      const now = this.now();

      // Always taint Path 2 on any OS mouse event (including right/middle click and prevented events).
      this.lastAnyOsInputAt.set(wc, now);
      if (event?.defaultPrevented) return;

      if (mouse.type === 'mouseUp' && mouse.button === 'left' && !this.isSyntheticInput(wc, now)) {
        this.lastOopifInputAt.set(wc, now);
      }
    };

    const onBeforeInput = (
      event?: { defaultPrevented?: boolean },
      input?: {
        type?:         unknown;
        key?:          unknown;
        isAutoRepeat?: unknown;
        meta?:         unknown;
        control?:      unknown;
        alt?:          unknown;
      },
    ): void => {
      if (input?.type !== 'keyDown' && input?.type !== 'keyUp') return;
      const now = this.now();

      // Always taint Path 2 on any OS keyboard event (including non-activating keys and shortcuts).
      this.lastAnyOsInputAt.set(wc, now);
      if (event?.defaultPrevented) return;
      if (this.isSyntheticInput(wc, now)) return;

      if (
        input.type === 'keyDown'
        && !input.isAutoRepeat
        && !input.meta
        && !input.control
        && !input.alt
        && (input.key === 'Enter' || input.key === ' ')
      ) {
        this.lastOopifInputAt.set(wc, now);
        if (input.key === ' ') {
          this.pendingSpaceKeyDownAt.set(wc, now);
        }
      } else if (input.type === 'keyUp' && input.key === ' ') {
        const downTs = this.pendingSpaceKeyDownAt.get(wc);
        this.pendingSpaceKeyDownAt.delete(wc);
        const readyTs = this.readyAt.get(wc);
        if (
          downTs !== undefined
          && readyTs !== undefined
          && downTs >= readyTs
          && now >= downTs
          && now - downTs <= DashboardPromptBridgeGuard.SPACE_HOLD_MAX_MS
        ) {
          this.lastOopifInputAt.set(wc, now);
        }
      }
    };

    const onInputEvent = (
      _event?: unknown,
      input?: {
        type?:         unknown;
        button?:       unknown;
        key?:          unknown;
        isAutoRepeat?: unknown;
        meta?:         unknown;
        control?:      unknown;
        alt?:          unknown;
      },
    ): void => {
      if (typeof input?.type !== 'string' || !DashboardPromptBridgeGuard.MAIN_FRAME_INPUT_TYPES.has(input.type)) {
        return;
      }

      const now = this.now();
      this.lastAnyOsInputAt.set(wc, now);

      if (this.hasOopifPreviewFrame(wc)) {
        // Main-frame RWH input fires synchronously after before-* in the same C++ frame.
        // Clear any OOPIF gesture candidate immediately so host-chrome input has a 0ms race window.
        this.lastOopifInputAt.delete(wc);
        this.pendingSpaceKeyDownAt.delete(wc);
        return;
      }

      if (this.isSyntheticInput(wc, now)) return;

      // Same-process fallback (about:srcdoc without OOPIF or input-event-only callers).
      if (input.type === 'mouseUp' && (input.button === undefined || input.button === 'left')) {
        this.lastOopifInputAt.set(wc, now);
      } else if (
        input.type === 'keyDown'
        && !input.isAutoRepeat
        && !input.meta
        && !input.control
        && !input.alt
        && (input.key === undefined || input.key === 'Enter' || input.key === ' ')
      ) {
        this.lastOopifInputAt.set(wc, now);
      }
    };

    const onDestroyed = (): void => {
      this.clear(wc);
    };

    this.attachedListeners.set(wc, {
      onBeforeMouse,
      onBeforeInput,
      onInputEvent,
      onDestroyed,
    });

    wc.on('before-mouse-event', onBeforeMouse);
    wc.on('before-input-event', onBeforeInput);
    wc.on('input-event', onInputEvent);
    if (typeof wc.once === 'function') {
      wc.once('destroyed', onDestroyed);
    } else {
      wc.on('destroyed', onDestroyed);
    }
  }

  /**
   * Mark a preview WebContents ready immediately before loading a preview document.
   * Deletes any previously recorded OOPIF input candidate so pre-load clicks
   * (pinned pill, #pReload) cannot authorize an inline script during HTML parsing,
   * while preserving Path 2 OS/fallback taint timestamps.
   */
  markReady(wc: DashboardWebContentsLike): void {
    if (!wc) return;
    this.attach(wc);
    this.readyAt.set(wc, this.now());
    this.lastOopifInputAt.delete(wc);
    this.pendingSpaceKeyDownAt.delete(wc);
  }

  /** Validate payload schema, atomically consume one user gesture or untainted AX activation, and enforce rate limits. */
  validateAndConsume(
    wc: DashboardWebContentsLike,
    payload: unknown,
    hostContext?: DashboardPromptBridgeHostContext,
  ): DashboardPromptValidationResult {
    const readyTs = this.readyAt.get(wc);
    if (readyTs === undefined) {
      return { ok: false, reason: 'preview-not-ready' };
    }

    const parsed = this.validatePayload(payload);
    if (!parsed.ok) return parsed;

    const now = this.now();
    if (this.isSyntheticInput(wc, now)) {
      return { ok: false, reason: 'missing-user-gesture' };
    }

    // Path 1: genuine post-ready OOPIF OS mouse/keyboard gesture within 1000ms.
    const inputTs = this.lastOopifInputAt.get(wc);
    const path1Valid = inputTs !== undefined
      && inputTs >= readyTs
      && now >= inputTs
      && now - inputTs <= DashboardPromptBridgeGuard.GESTURE_WINDOW_MS;
    const isStalePath1 = inputTs !== undefined
      && inputTs >= readyTs
      && (now < inputTs || now - inputTs > DashboardPromptBridgeGuard.GESTURE_WINDOW_MS);

    if (inputTs !== undefined && !path1Valid) {
      this.lastOopifInputAt.delete(wc);
    }

    // Path 2: untainted User Activation v2 + focused OOPIF preview frame (e.g. macOS AXPress).
    let path2Valid = false;
    if (!path1Valid) {
      const anyOsTs = this.lastAnyOsInputAt.get(wc);
      const lastFallbackTs = this.lastUserActivationFallbackAt.get(wc);
      const osUntainted = anyOsTs === undefined
        || (now >= anyOsTs && now - anyOsTs > DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS);
      const fallbackUntainted = lastFallbackTs === undefined
        || (now >= lastFallbackTs && now - lastFallbackTs > DashboardPromptBridgeGuard.USER_ACTIVATION_TAINT_MS);
      path2Valid = hostContext?.userActivationActive === true
        && hostContext?.iframeFocused === true
        && !this.isSyntheticInput(wc, now)
        && this.hasOopifPreviewFrame(wc)
        && osUntainted
        && fallbackUntainted;
    }

    if (!path1Valid && !path2Valid) {
      return { ok: false, reason: isStalePath1 ? 'stale-user-gesture' : 'missing-user-gesture' };
    }

    // Consume atomically so one gesture or AX activation can authorize at most one attempt.
    if (path1Valid) {
      this.lastOopifInputAt.delete(wc);
    } else {
      this.lastUserActivationFallbackAt.set(wc, now);
    }

    const existing = this.dispatchTimestamps.get(wc) ?? [];
    const recent = existing.filter(ts => ts <= now && now - ts < DashboardPromptBridgeGuard.RATE_WINDOW_MS);
    const lastDispatch = recent.at(-1);
    if (lastDispatch !== undefined && now - lastDispatch < DashboardPromptBridgeGuard.MIN_COOLDOWN_MS) {
      this.dispatchTimestamps.set(wc, recent);
      return { ok: false, reason: 'cooldown' };
    }

    if (recent.length >= DashboardPromptBridgeGuard.MAX_DISPATCHES_PER_WINDOW) {
      this.dispatchTimestamps.set(wc, recent);
      return { ok: false, reason: 'rate-limited' };
    }

    recent.push(now);
    this.dispatchTimestamps.set(wc, recent);
    return { ok: true, prompt: parsed.prompt, mode: parsed.mode };
  }

  /** Detach all listeners and clear all per-WebContents tracking state. */
  clear(wc: DashboardWebContentsLike): void {
    if (!wc) return;
    const bound = this.attachedListeners.get(wc);
    if (bound) {
      this.detachListener(wc, 'before-mouse-event', bound.onBeforeMouse);
      this.detachListener(wc, 'before-input-event', bound.onBeforeInput);
      this.detachListener(wc, 'input-event', bound.onInputEvent);
      this.detachListener(wc, 'destroyed', bound.onDestroyed);
      this.attachedListeners.delete(wc);
    }
    this.lastOopifInputAt.delete(wc);
    this.pendingSpaceKeyDownAt.delete(wc);
    this.lastAnyOsInputAt.delete(wc);
    this.lastUserActivationFallbackAt.delete(wc);
    this.readyAt.delete(wc);
    this.dispatchTimestamps.delete(wc);
  }

  private detachListener(
    wc: DashboardWebContentsLike,
    event: string,
    listener: (...args: any[]) => void,
  ): void {
    if (typeof wc.removeListener === 'function') {
      wc.removeListener(event, listener);
    } else if (typeof wc.off === 'function') {
      wc.off(event, listener);
    }
  }

  private validatePayload(payload: unknown): DashboardPromptValidationResult {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { ok: false, reason: 'invalid-payload' };
    }
    const record = payload as Record<string, unknown>;
    if (record.action !== 'send-prompt') {
      return { ok: false, reason: 'invalid-action' };
    }
    if (typeof record.prompt !== 'string') {
      return { ok: false, reason: 'invalid-prompt' };
    }
    if (this.hasDisallowedControlChar(record.prompt)) {
      return { ok: false, reason: 'invalid-characters' };
    }
    const trimmed = record.prompt.trim();
    if (!trimmed) {
      return { ok: false, reason: 'empty-prompt' };
    }
    if (trimmed.length > DashboardPromptBridgeGuard.MAX_PROMPT_LENGTH) {
      return { ok: false, reason: 'prompt-too-long' };
    }

    let mode: DashboardPromptMode = 'new-chat';
    if (record.mode !== undefined) {
      if (record.mode !== 'new-chat' && record.mode !== 'prefill') {
        return { ok: false, reason: 'invalid-mode' };
      }
      mode = record.mode;
    }

    return { ok: true, prompt: trimmed, mode };
  }

  private hasDisallowedControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code === 0x7F || (code < 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D)) {
        return true;
      }
    }
    return false;
  }
}
