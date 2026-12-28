// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref, type Ref } from 'vue';

import type { ActiveChatHeartbeatView } from '@pkg/shared/chatHeartbeat';

type ListResult = { success: true; heartbeats: ActiveChatHeartbeatView[] } | { success: false; error: string };
type TurnOffResult = { success: true } | { success: false; error: string };

export interface LiveHeartbeatsIpc {
  invoke(channel: 'heartbeats-admin:list'): Promise<ListResult>;
  invoke(channel: 'heartbeats-admin:turn-off', input: { threadId: string }): Promise<TurnOffResult>;
  on(channel: 'heartbeats-admin:changed', listener: () => void): unknown;
  removeListener(channel: 'heartbeats-admin:changed', listener: () => void): unknown;
}

/** Owns the Live Agents heartbeat list: loading, push/snapshot-driven refresh and one-click turn-off. */
export class LiveHeartbeatsController {
  readonly heartbeats: Ref<ActiveChatHeartbeatView[]> = ref([]);
  readonly loaded: Ref<boolean> = ref(false);
  readonly error: Ref<string> = ref('');
  readonly rowErrors: Ref<Record<string, string>> = ref({});
  readonly pending: Ref<Set<string>> = ref(new Set());
  private inFlight: Promise<void> | null = null;
  private lastRefreshAt = 0;
  private readonly onChanged = () => { void this.refresh() };

  private rerun = false;

  constructor(private readonly ipc: LiveHeartbeatsIpc, private readonly now: () => number = Date.now,
    private readonly minSnapshotGapMs = 5_000) {}

  /** Loads once and follows main's heartbeat change events. */
  start(): void {
    this.ipc.on('heartbeats-admin:changed', this.onChanged);
    void this.refresh();
  }

  dispose(): void {
    this.ipc.removeListener('heartbeats-admin:changed', this.onChanged);
  }

  /** Piggybacks on the page's live-agents snapshot stream, at most once per minSnapshotGapMs. */
  snapshotChanged(): void {
    if (this.now() - this.lastRefreshAt >= this.minSnapshotGapMs) void this.refresh();
  }

  refresh(): Promise<void> {
    if (this.inFlight) {
      // A change arrived mid-read: that read may predate it, so run one more read when it ends.
      this.rerun = true;
      return this.inFlight;
    }
    this.lastRefreshAt = this.now();
    this.inFlight = this.load().finally(() => {
      this.inFlight = null;
      if (this.rerun) {
        this.rerun = false;
        void this.refresh();
      }
    });
    return this.inFlight;
  }

  isPending(threadId: string): boolean {
    return this.pending.value.has(threadId);
  }

  async turnOff(threadId: string): Promise<boolean> {
    if (this.isPending(threadId)) return false;
    this.pending.value = new Set(this.pending.value).add(threadId);
    this.setRowError(threadId, '');
    try {
      const result = await this.ipc.invoke('heartbeats-admin:turn-off', { threadId });
      if (!result.success) throw new Error(result.error || 'The heartbeat could not be turned off.');
      this.heartbeats.value = this.heartbeats.value.filter(view => view.threadId !== threadId);
      return true;
    } catch (error) {
      this.setRowError(threadId, this.message(error));
      return false;
    } finally {
      const next = new Set(this.pending.value);
      next.delete(threadId);
      this.pending.value = next;
      // A list read that started before the turn-off may still hold the old row.
      await this.inFlight?.catch(() => undefined);
      await this.refresh();
    }
  }

  private async load(): Promise<void> {
    try {
      const result = await this.ipc.invoke('heartbeats-admin:list');
      if (!result.success) throw new Error(result.error);
      this.heartbeats.value = result.heartbeats;
      this.error.value = '';
      const live = new Set(result.heartbeats.map(view => view.threadId));
      this.rowErrors.value = Object.fromEntries(Object.entries(this.rowErrors.value).filter(([id]) => live.has(id)));
    } catch (error) {
      this.error.value = this.message(error);
    } finally {
      this.loaded.value = true;
    }
  }

  private setRowError(threadId: string, message: string): void {
    const next = { ...this.rowErrors.value };
    if (message) next[threadId] = message;
    else delete next[threadId];
    this.rowErrors.value = next;
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
