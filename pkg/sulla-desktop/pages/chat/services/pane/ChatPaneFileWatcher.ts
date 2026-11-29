// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneFilesRecord, ChatPaneIpc } from './ChatPaneIpc';

export interface ChatPaneTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ChatPaneFileWatchOptions {
  intervalMs?:    number;
  maxIntervalMs?: number;
}

/**
 * Notices when a shown Files document changes by polling its metadata
 * (`current_version_id`) through the Files service, only while the pane is
 * visible. Bounded: one request in flight, exponential backoff on errors.
 *
 * Why a poll: the only Files change feed (`files-ui:watch`) is a single feed
 * per renderer and collection, owned by the File Manager; subscribing from the
 * pane would replace the File Manager's feed in the same window.
 */
export class ChatPaneFileWatcher {
  private handle: unknown = null;
  /** Bumped by every watch()/stop(); a tick from an older generation never schedules or reports again. */
  private generation = 0;
  private failures = 0;
  private knownVersion = '';

  constructor(
    private readonly ipc: ChatPaneIpc,
    private readonly timers: ChatPaneTimers,
    private readonly isVisible: () => boolean,
    private readonly options: ChatPaneFileWatchOptions = {},
  ) {}

  /** Starts watching; `onChange` runs once per detected new version (or deletion). */
  watch(fileId: string, versionId: string, onChange: (versionId: string) => void): void {
    this.stop();
    const generation = this.generation;
    this.failures = 0;
    this.knownVersion = versionId;
    const tick = async(): Promise<void> => {
      if (generation !== this.generation) return;
      this.handle = null;
      if (this.isVisible()) {
        try {
          const record = await this.ipc.invoke('sulla-files:metadata', { fileId }) as ChatPaneFilesRecord;
          if (generation !== this.generation) return;
          this.failures = 0;
          const next = record?.deleted_at ? 'deleted' : String(record?.current_version_id || '');
          if (next && next !== this.knownVersion) {
            this.knownVersion = next;
            onChange(next);
            // onChange may have restarted or stopped this watcher.
            if (generation !== this.generation) return;
          }
        } catch {
          if (generation !== this.generation) return;
          this.failures++;
        }
      }
      this.schedule(tick, generation);
    };
    this.schedule(tick, generation);
  }

  stop(): void {
    this.generation++;
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }

  private schedule(tick: () => Promise<void>, generation: number): void {
    if (generation !== this.generation) return;
    const base = this.options.intervalMs ?? 4_000;
    const max = this.options.maxIntervalMs ?? 60_000;
    const delay = Math.min(max, base * 2 ** Math.min(this.failures, 6));
    this.handle = this.timers.setTimeout(() => { void tick() }, delay);
  }
}
