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

/**
 * Main-process gesture, schema, and rate-limit guard for the one-way
 * Sulla Files HTML dashboard prompt bridge.
 *
 * Only genuine, non-synthetic OS input events observed on the sender's
 * WebContents after the preview frame is marked ready may authorize a single
 * prompt dispatch. Pre-load clicks (e.g. clicking a pinned pill or #pReload)
 * are explicitly cleared when markReady() runs before navigation.
 */
export class DashboardPromptBridgeGuard {
  static readonly MAX_PROMPT_LENGTH = 4_000;
  static readonly GESTURE_WINDOW_MS = 1_000;
  static readonly RATE_WINDOW_MS = 60_000;
  static readonly MAX_DISPATCHES_PER_WINDOW = 5;
  static readonly MIN_COOLDOWN_MS = 1_000;

  private readonly attached = new WeakSet<WebContents>();
  private readonly lastInputAt = new WeakMap<WebContents, number>();
  private readonly readyAt = new WeakMap<WebContents, number>();
  private readonly dispatchTimestamps = new WeakMap<WebContents, number[]>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly isSyntheticInput: (wc: WebContents, now: number) => boolean = isRecentSyntheticInput,
  ) {}

  /** Observe genuine OS input events on a WebContents and clean up on destruction. */
  attach(wc: WebContents): void {
    if (!wc || this.attached.has(wc)) return;
    this.attached.add(wc);

    wc.on('input-event', (_event, input) => {
      if (!this.isGestureInputType(input?.type)) return;
      const timestamp = this.now();
      if (this.isSyntheticInput(wc, timestamp)) return;
      this.lastInputAt.set(wc, timestamp);
    });

    if (typeof wc.once === 'function') {
      wc.once('destroyed', () => {
        this.clear(wc);
      });
    }
  }

  /**
   * Mark a preview WebContents ready immediately before loading a preview document.
   * Deletes any previously recorded input timestamp so pre-load clicks (pinned pill,
   * #pReload) cannot authorize an inline script during HTML parsing.
   */
  markReady(wc: WebContents): void {
    if (!wc) return;
    this.readyAt.set(wc, this.now());
    this.lastInputAt.delete(wc);
  }

  /** Validate payload schema, atomically consume one OS user gesture, and enforce rate limits. */
  validateAndConsume(wc: WebContents, payload: unknown): DashboardPromptValidationResult {
    const readyTs = this.readyAt.get(wc);
    if (readyTs === undefined) {
      return { ok: false, reason: 'preview-not-ready' };
    }

    const parsed = this.validatePayload(payload);
    if (!parsed.ok) return parsed;

    const now = this.now();
    const inputTs = this.lastInputAt.get(wc);
    if (inputTs === undefined || inputTs <= readyTs) {
      return { ok: false, reason: 'missing-user-gesture' };
    }

    const age = now - inputTs;
    if (age < 0 || age > DashboardPromptBridgeGuard.GESTURE_WINDOW_MS) {
      this.lastInputAt.delete(wc);
      return { ok: false, reason: 'stale-user-gesture' };
    }

    // Consume atomically so one OS gesture can authorize at most one dispatch.
    this.lastInputAt.delete(wc);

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

  /** Clear all per-WebContents tracking state. */
  clear(wc: WebContents): void {
    this.lastInputAt.delete(wc);
    this.readyAt.delete(wc);
    this.dispatchTimestamps.delete(wc);
    this.attached.delete(wc);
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

  private isGestureInputType(type: unknown): boolean {
    return type === 'mouseDown'
      || type === 'mouseUp'
      || type === 'keyDown'
      || type === 'rawKeyDown'
      || type === 'keyUp';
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
