// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LiveThreadPatch, LiveThreadRemovals } from '@pkg/shared/LiveThreadStateMerge';
import type { ModelDescriptor, RemoteThreadBinding } from './Thread';

export type ThreadSettingsPatch = LiveThreadPatch<ModelDescriptor, RemoteThreadBinding>;

/** A collection whose live removals are recorded. */
export type LiveCollection = keyof LiveThreadRemovals;

/** What was recorded for one field, so a tentative change can be undone exactly. */
export type RecordedField<K extends keyof ThreadSettingsPatch> =
  | { recorded: false }
  | { recorded: true; value: ThreadSettingsPatch[K] };

/**
 * Records what the live chat DELIBERATELY did while it is open under an
 * existing thread id whose stored copy has not been read yet.
 *
 * It is told about a change only at the action: a person's rename, model /
 * provider / agent pick or run location, the remote-device binding the remote
 * session sets, and every queue, staged or artifact id the chat removes.
 * Placeholder values, system normalisation (the selector watch switching the
 * model to "Default") and automatic titles never reach it, so nothing is
 * inferred from comparing values or snapshots.
 */
export class LiveThreadEdits {
  private recording = false;
  private fields: ThreadSettingsPatch = {};
  private removals: Record<LiveCollection, Set<string>> = LiveThreadEdits.noIds();

  /** The stored copy is unknown from now on: record live changes. */
  begin(): void {
    this.recording = true;
    this.fields = {};
    this.removals = LiveThreadEdits.noIds();
  }

  /** The chat now holds the whole thread: stop recording. */
  end(): void {
    this.begin();
    this.recording = false;
  }

  /** True while the stored copy is unknown. */
  get active(): boolean {
    return this.recording;
  }

  record(change: ThreadSettingsPatch): void {
    if (this.recording) this.fields = { ...this.fields, ...change };
  }

  /** What is recorded for `key` now; hand it to `restore` to undo a tentative change. */
  recorded<K extends keyof ThreadSettingsPatch>(key: K): RecordedField<K> {
    return key in this.fields ? { recorded: true, value: this.fields[key] } : { recorded: false };
  }

  /** Undo a tentative change: `key` goes back to exactly what `prior` held (un-recorded if nothing was). */
  restore<K extends keyof ThreadSettingsPatch>(key: K, prior: RecordedField<K>): void {
    if (!this.recording) return;
    const fields: ThreadSettingsPatch = { ...this.fields };
    delete fields[key];
    if (prior.recorded) fields[key] = prior.value;
    this.fields = fields;
  }

  /** The chat replaced `collection`'s items `before` with `after`: every id it dropped was removed live. */
  replaced(collection: LiveCollection, before: readonly { id: string }[], after: readonly { id: string }[]): void {
    if (!this.recording) return;
    const kept = new Set(after.map(item => String(item.id)));
    for (const item of before) if (!kept.has(String(item.id))) this.removals[collection].add(String(item.id));
  }

  /** The patch a save carries: the recorded fields plus every id removed since recording began. */
  patch(): ThreadSettingsPatch {
    const removed: LiveThreadRemovals = {};
    for (const key of Object.keys(this.removals) as LiveCollection[]) {
      if (this.removals[key].size) removed[key] = [...this.removals[key]];
    }
    return { ...this.fields, ...(Object.keys(removed).length ? { removed } : {}) };
  }

  private static noIds(): Record<LiveCollection, Set<string>> {
    return { queue: new Set(), staged: new Set(), artifacts: new Set() };
  }
}
