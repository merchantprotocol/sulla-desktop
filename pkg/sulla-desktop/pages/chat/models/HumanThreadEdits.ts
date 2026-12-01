// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ModelDescriptor, Thread, ThreadState } from './Thread';

/**
 * Thread settings a person changed while the chat did not yet hold the
 * thread's stored settings. Only these are written over the stored copy.
 */
export interface ThreadSettingsPatch {
  title?:       string;
  providerId?:  string | null;
  agentId?:     string | null;
  runLocation?: Thread['runLocation'];
  model?:       ModelDescriptor;
}

/**
 * Records which thread settings a PERSON changed while the chat is open under
 * an existing thread id whose stored settings have not been read yet.
 *
 * It is told about a change only from human actions (rename, model / provider /
 * agent pick, run location). Placeholder values, system normalisation (the
 * selector watch switching the model to "Default") and automatic titles never
 * reach it, so nothing is inferred from comparing values.
 */
export class HumanThreadEdits {
  private recording = false;
  private fields: ThreadSettingsPatch = {};

  /** The stored settings are unknown from now on: record human changes. */
  begin(): void {
    this.recording = true;
    this.fields = {};
  }

  /** The chat now holds the whole thread's settings: stop recording. */
  end(): void {
    this.recording = false;
    this.fields = {};
  }

  /** True while the stored settings are unknown. */
  get active(): boolean {
    return this.recording;
  }

  record(change: ThreadSettingsPatch): void {
    if (this.recording) this.fields = { ...this.fields, ...change };
  }

  /** The recorded human changes (a copy). */
  patch(): ThreadSettingsPatch {
    return { ...this.fields };
  }

  /** `stored` with exactly the fields of `patch` written over it; every other stored setting is kept. */
  static apply(stored: ThreadState, patch: ThreadSettingsPatch | undefined): ThreadState {
    const { settingsPatch: _patch, ...state } = stored;
    if (!patch) return state;
    const { model, ...thread } = patch;
    return { ...state, thread: { ...state.thread, ...thread }, ...(model ? { model } : {}) };
  }
}
