// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LiveThreadPatch, LiveThreadRemovals } from '@pkg/shared/LiveThreadStateMerge';
import type { ModelDescriptor, RemoteThreadBinding } from './Thread';

export type ThreadSettingsPatch = LiveThreadPatch<ModelDescriptor, RemoteThreadBinding>;

/** The collection ids a save holds, by collection. */
export type LiveCollectionIds = Record<keyof LiveThreadRemovals, readonly string[]>;

/**
 * Records what the live chat DELIBERATELY set while it is open under an
 * existing thread id whose stored copy has not been read yet.
 *
 * It is told about a change only at the action: a person's rename, model /
 * provider / agent pick or run location, and the remote-device binding the
 * remote session sets. Placeholder values, system normalisation (the selector
 * watch switching the model to "Default") and automatic titles never reach it,
 * so nothing is inferred from comparing values. Queue, staged and artifact ids
 * a save carried and a later save no longer holds were removed live; they are
 * reported so an older stored copy can't bring them back.
 */
export class LiveThreadEdits {
  private recording = false;
  private fields: ThreadSettingsPatch = {};
  private saved: Record<keyof LiveThreadRemovals, Set<string>> = LiveThreadEdits.noIds();

  /** The stored copy is unknown from now on: record live changes. */
  begin(): void {
    this.recording = true;
    this.fields = {};
    this.saved = LiveThreadEdits.noIds();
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

  /** The patch for a save that holds `current`: the recorded fields plus the ids removed since an earlier save. */
  patch(current: LiveCollectionIds): ThreadSettingsPatch {
    const removed: LiveThreadRemovals = {};
    for (const key of Object.keys(this.saved) as (keyof LiveThreadRemovals)[]) {
      const now = new Set(current[key]);
      const gone = [...this.saved[key]].filter(id => !now.has(id));
      for (const id of now) this.saved[key].add(id);
      if (gone.length) removed[key] = gone;
    }
    return { ...this.fields, ...(Object.keys(removed).length ? { removed } : {}) };
  }

  private static noIds(): Record<keyof LiveThreadRemovals, Set<string>> {
    return { queue: new Set(), staged: new Set(), artifacts: new Set() };
  }
}
